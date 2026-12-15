//! The MCP gateway's operation journal (#201): one row per brokered tool call. A row is written
//! before the call goes to the server and finished after, so a call a restart interrupted is known
//! and never sent again by itself. Arguments and results are never stored.
use crate::*;
use koko_protocol::{McpGatewayOperation, McpGatewayOperationState};

/// Why a call could not be journaled as a new operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpGatewayClaim {
    /// Recorded as running: send it.
    Started(uuid::Uuid),
    /// This session already sent this call; here is how it went.
    Seen(McpGatewayOperation),
}

const COLUMNS: &str = "id,thread_id,server,tool,state,started_at,finished_at,problem";

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<McpGatewayOperation> {
    let parse_time = |text: Option<String>| text.and_then(|t| DateTime::parse_from_rfc3339(&t).ok()).map(|t| t.with_timezone(&Utc));
    Ok(McpGatewayOperation {
        id: r.get::<_, String>(0)?.parse().unwrap_or_default(),
        thread_id: r.get::<_, String>(1)?.parse().unwrap_or_default(),
        server: r.get(2)?,
        tool: r.get(3)?,
        state: McpGatewayOperationState::parse(&r.get::<_, String>(4)?).unwrap_or(McpGatewayOperationState::Interrupted),
        started_at: parse_time(Some(r.get(5)?)).unwrap_or_default(),
        finished_at: parse_time(r.get(6)?),
        problem: r.get(7)?,
    })
}

impl Store {
    /// Record a call as running, unless this session already sent a call with this id.
    pub fn mcp_gateway_claim(
        &self,
        session_id: &str,
        call_id: &str,
        thread_id: ThreadId,
        server: &str,
        tool: &str,
    ) -> Result<McpGatewayClaim> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let seen = tx
                .query_row(
                    &format!("SELECT {COLUMNS} FROM mcp_gateway_operations WHERE session_id=?1 AND call_id=?2"),
                    params![session_id, call_id],
                    row,
                )
                .optional()?;
            if let Some(seen) = seen {
                return Ok(McpGatewayClaim::Seen(seen));
            }
            let id = uuid::Uuid::now_v7();
            tx.execute(
                "INSERT INTO mcp_gateway_operations(id,session_id,call_id,thread_id,server,tool,state,started_at) VALUES (?1,?2,?3,?4,?5,?6,'running',?7)",
                params![id.to_string(), session_id, call_id, thread_id.to_string(), server, tool, Utc::now().to_rfc3339()],
            )?;
            tx.commit()?;
            Ok(McpGatewayClaim::Started(id))
        })
    }

    /// Finish a running operation.
    pub fn mcp_gateway_finish(&self, id: uuid::Uuid, state: McpGatewayOperationState, problem: Option<&str>) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE mcp_gateway_operations SET state=?2, finished_at=?3, problem=?4 WHERE id=?1 AND state='running'",
                params![id.to_string(), state.as_str(), Utc::now().to_rfc3339(), problem],
            )?;
            Ok(())
        })
    }

    /// At startup: every operation still running was cut off by the stop. Returns how many.
    pub fn mcp_gateway_interrupt_running(&self) -> Result<usize> {
        self.with(|c| {
            Ok(c.execute(
                "UPDATE mcp_gateway_operations SET state='interrupted', finished_at=?1,
                 problem='Koko stopped while this call ran. It was not sent again; check the server before calling it again.'
                 WHERE state='running'",
                params![Utc::now().to_rfc3339()],
            )?)
        })
    }

    /// Newest first, at most `limit`, optionally for one server or thread.
    pub fn mcp_gateway_operations(
        &self,
        server: Option<&str>,
        thread_id: Option<ThreadId>,
        limit: usize,
    ) -> Result<Vec<McpGatewayOperation>> {
        self.with(|c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {COLUMNS} FROM mcp_gateway_operations
                 WHERE (?1 IS NULL OR server=?1) AND (?2 IS NULL OR thread_id=?2)
                 ORDER BY started_at DESC, id DESC LIMIT ?3"
            ))?;
            let rows = stmt.query_map(params![server, thread_id.map(|id| id.to_string()), limit as i64], row)?;
            Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
        })
    }

    /// Keep the newest `keep` operations.
    pub fn mcp_gateway_prune(&self, keep: usize) -> Result<usize> {
        self.with(|c| {
            Ok(c.execute(
                "DELETE FROM mcp_gateway_operations WHERE state!='running' AND id NOT IN
                 (SELECT id FROM mcp_gateway_operations ORDER BY started_at DESC, id DESC LIMIT ?1)",
                params![keep as i64],
            )?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_is_journaled_once_per_session_and_a_restart_marks_it_interrupted() {
        let store = Store::open_in_memory().unwrap();
        let thread = uuid::Uuid::now_v7();
        let McpGatewayClaim::Started(id) = store.mcp_gateway_claim("s1", "mcp:7", thread, "github", "create_issue").unwrap() else {
            panic!("a new call starts")
        };
        let McpGatewayClaim::Seen(seen) = store.mcp_gateway_claim("s1", "mcp:7", thread, "github", "create_issue").unwrap() else {
            panic!("the same call is not sent twice")
        };
        assert_eq!((seen.id, seen.state), (id, McpGatewayOperationState::Running));
        assert!(matches!(store.mcp_gateway_claim("s2", "mcp:7", thread, "github", "create_issue").unwrap(), McpGatewayClaim::Started(_)));
        assert_eq!(store.mcp_gateway_interrupt_running().unwrap(), 2);
        let listed = store.mcp_gateway_operations(Some("github"), Some(thread), 10).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|op| op.state == McpGatewayOperationState::Interrupted && op.finished_at.is_some()));
        // A finished operation stays finished.
        store.mcp_gateway_finish(id, McpGatewayOperationState::Completed, None).unwrap();
        assert!(store.mcp_gateway_operations(None, None, 10).unwrap().iter().all(|op| op.state == McpGatewayOperationState::Interrupted));
    }

    #[test]
    fn finishing_records_the_outcome_and_pruning_keeps_the_newest() {
        let store = Store::open_in_memory().unwrap();
        let thread = uuid::Uuid::now_v7();
        for n in 0..5 {
            let McpGatewayClaim::Started(id) = store.mcp_gateway_claim("s", &n.to_string(), thread, "a", "t").unwrap() else { panic!() };
            store.mcp_gateway_finish(id, McpGatewayOperationState::Failed, Some("nope")).unwrap();
        }
        assert_eq!(store.mcp_gateway_operations(None, None, 2).unwrap().len(), 2);
        assert_eq!(store.mcp_gateway_operations(None, None, 10).unwrap()[0].problem.as_deref(), Some("nope"));
        assert_eq!(store.mcp_gateway_prune(3).unwrap(), 2);
        assert_eq!(store.mcp_gateway_operations(None, None, 10).unwrap().len(), 3);
    }
}
