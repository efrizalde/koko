//! Contentless FTS5 stores postings only. The event log owns the text and
//! remains authoritative for substring matching, ranking and jump targets.
use super::{SearchQuery, Store, message_text_sql};
use anyhow::{Result, anyhow};
use rusqlite::params;

impl SearchQuery {
    // A single posting lookup serves snapshot selection, ranking and all
    // excerpts. Temp tables are connection-local, even on a read-only WAL reader.
    pub(super) fn prepare_candidates(&self, conn: &rusqlite::Connection) -> Result<bool> {
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS history_candidates(seq INTEGER PRIMARY KEY);
            DELETE FROM temp.history_candidates;",
        )?;
        let query = self.fts_query();
        if query.is_empty() {
            return Ok(false);
        }
        conn.execute(
            "INSERT OR IGNORE INTO temp.history_candidates SELECT rowid FROM history_fts(?1)
              UNION ALL SELECT seq FROM history_pending",
            [query],
        )?;
        Ok(true)
    }

    fn fts_query(&self) -> String {
        let terms = if self.terms.is_empty() { std::slice::from_ref(&self.phrase) } else { &self.terms };
        let mut alternatives = Vec::new();
        // Accent-sensitive ranking can use a different spelling from the
        // folded candidate predicate. Include both sets of possible hits.
        let exact = if self.exact_terms.is_empty() { std::slice::from_ref(&self.exact_phrase) } else { &self.exact_terms };
        for term in terms.iter().chain(&self.parts).chain(exact) {
            // detail=none accepts only single trigrams. Sample a bounded
            // prefix of each alternative, quoting all FTS syntax literally.
            let prefix: Vec<_> = term.chars().take(12).collect();
            if prefix.len() < 3 || prefix.contains(&'\0') {
                return String::new();
            }
            let grams = prefix
                .windows(3)
                .map(|gram| {
                    let text = gram.iter().collect::<String>().replace('"', "\"\"");
                    format!("\"{text}\"")
                })
                .collect::<Vec<_>>();
            let alternative = format!("({})", grams.join(" AND "));
            if !alternatives.contains(&alternative) {
                alternatives.push(alternative);
            }
        }
        alternatives.join(" OR ")
    }
}

impl Store {
    /// Process one bounded batch. A concurrent edit changes the revision,
    /// leaving the new version queued. No text is folded on the shared writer.
    pub fn index_history_step(&self) -> Result<bool> {
        let _job = match self.storage.job.try_lock() {
            Ok(job) => job,
            Err(std::sync::TryLockError::WouldBlock) => return Ok(true),
            Err(_) => return Err(anyhow!("storage job lock poisoned")),
        };
        let batch = self.with_scan_reader(|reader| {
            let sql = format!(
                "SELECT p.seq,p.revision,{} FROM history_pending p
                LEFT JOIN events e ON e.seq=p.seq AND e.kind IN ('turn_started','assistant_message_completed')
                ORDER BY p.seq LIMIT 16",
                message_text_sql()
            );
            let mut stmt = reader.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            let mut batch = Vec::new();
            let mut bytes = 0;
            while let Some(row) = rows.next()? {
                let text: String = row.get(2)?;
                // The FTS tokenizer stops at NUL. Keep subsequent text searchable.
                let mut folded = crate::search_fold::fold_search_text(&text).replace('\0', " ");
                if !text.is_ascii() {
                    let exact = crate::search_fold::exact_search_text(&text);
                    if exact != folded {
                        folded.push(' ');
                        folded.push_str(&exact.replace('\0', " "));
                    }
                }
                bytes += folded.len();
                batch.push((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, folded));
                if bytes >= 64 * 1024 {
                    break;
                }
            }
            Ok(batch)
        })?;
        if batch.is_empty() {
            return Ok(false);
        }
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            {
                let mut claim = tx.prepare("DELETE FROM history_pending WHERE seq=? AND revision=?")?;
                let mut remove = tx.prepare("DELETE FROM history_fts WHERE rowid=?")?;
                let mut add = tx.prepare("INSERT INTO history_fts(rowid,body) VALUES (?,?)")?;
                for (seq, revision, text) in batch {
                    if claim.execute(params![seq, revision])? == 0 {
                        continue;
                    }
                    remove.execute([seq])?;
                    if !text.is_empty() {
                        add.execute(params![seq, text])?;
                    }
                }
            }
            tx.commit()?;
            Ok(true)
        })
    }
}
