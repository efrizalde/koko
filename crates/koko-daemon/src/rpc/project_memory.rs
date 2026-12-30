//! `memory.*` for a project's memory: the same methods as a Pal's, for the project's own scope.

use std::collections::HashMap;

use koko_protocol::{MemoryScopeInfo, ProjectId};

use super::pals::memory_err;
use super::*;
use crate::pal_memory::MemoryError;

/// The project a `memory.*` call is about, when it is about one.
pub(super) fn project_of(method: &str, params: &Value) -> Option<ProjectId> {
    if !method.starts_with("memory.") {
        return None;
    }
    match serde_json::from_value(params.get("scope")?.clone()) {
        Ok(MemoryScope::Project { project_id }) => Some(project_id),
        _ => None,
    }
}

/// Run `work` off the runtime: a search ranks for tens of milliseconds, and any call can wait for a
/// turn that is being learned from.
async fn blocking<T: Send + 'static>(
    state: &AppState,
    work: impl FnOnce(&crate::project_memory::ProjectMemory) -> Result<T, MemoryError> + Send + 'static,
) -> Result<T, RpcError> {
    let memory = state.orchestrator.project_memory().clone();
    tokio::task::spawn_blocking(move || work(&memory)).await.map_err(internal)?.map_err(memory_err)
}

/// The projects with something saved that this client may see. They stay listed while the experiment
/// is off, so what it saved can still be read and deleted. A file that can't be read lists none: the
/// experiment never hides the Pals' memories beside it.
pub(super) async fn scopes(state: &AppState, ctx: &ConnectionCtx) -> Result<Vec<MemoryScopeInfo>, RpcError> {
    let counts = blocking(state, |memory| memory.counts()).await.unwrap_or_else(|error| {
        tracing::warn!(error = %error.message, "could not list the project memories");
        Vec::new()
    });
    let counts: HashMap<ProjectId, u32> = counts.into_iter().collect();
    if counts.is_empty() {
        return Ok(Vec::new());
    }
    let enabled = state.orchestrator.project_memory_enabled();
    let projects = state.store.projects_list().map_err(internal)?;
    Ok(projects
        .into_iter()
        .filter(|project| ctx.principal.allows_project(project.id))
        .filter_map(|project| {
            let entries = *counts.get(&project.id)?;
            Some(MemoryScopeInfo {
                scope: MemoryScope::Project { project_id: project.id },
                label: project.name,
                entries,
                index_bytes: 0,
                enabled,
            })
        })
        .collect())
}

pub(super) async fn dispatch(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    project: ProjectId,
    params: Value,
) -> Result<Value, RpcError> {
    require_project(&ctx.principal, project)?;
    match method {
        MemoryList::NAME => ok(MemoryListResult { entries: blocking(state, move |memory| memory.list(project)).await? }),
        MemoryRead::NAME => {
            let p: MemoryReadParams = parse(params)?;
            ok(blocking(state, move |memory| memory.read(project, &p.name)).await?)
        }
        MemorySearch::NAME => {
            let p: MemorySearchParams = parse(params)?;
            let limit = p.limit.unwrap_or(20).clamp(1, 60) as usize;
            ok(MemorySearchResult { hits: blocking(state, move |memory| memory.search(project, &p.query, limit)).await? })
        }
        MemoryUpdate::NAME => {
            let p: MemoryUpdateParams = parse(params)?;
            ok(blocking(state, move |memory| memory.update(project, &p.name, &p.title, &p.body, p.expected_updated_at, p.force)).await?)
        }
        MemoryDelete::NAME => {
            let p: MemoryDeleteParams = parse(params)?;
            blocking(state, move |memory| memory.delete(project, &p.name, p.expected_updated_at, p.force)).await?;
            ok(Empty {})
        }
        MemoryClear::NAME => {
            let p: MemoryClearParams = parse(params)?;
            if !p.confirm {
                return Err(RpcError::invalid_params("confirm to clear every entry in this memory"));
            }
            blocking(state, move |memory| memory.clear(project)).await?;
            ok(Empty {})
        }
        _ => Err(RpcError::invalid_params("this memory belongs to a project")),
    }
}
