// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

use super::pals::{pal_anyhow, pal_err};
use super::*;

/// Koko Pals learning (#248): drafts from a description, the learning switches and Run
/// review now. Pals live in free chat, so a client restricted to some projects needs free
/// chat among them.
pub(super) async fn dispatch_part_pal_learning(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    if !matches!(
        method,
        PalsHeartbeat::NAME | PalsDraftsCreate::NAME | PalsLearningGet::NAME | PalsLearningSet::NAME | PalsLearningRun::NAME
    ) {
        return Ok(Value::Null);
    }
    let params = slot.take().unwrap_or_default();
    if ctx.principal.allowed_projects.is_some() {
        require_project(&ctx.principal, free_chat_project_id())?;
    }
    let orchestrator = &state.orchestrator;
    match method {
        PalsDraftsCreate::NAME => {
            let p: PalsDraftsCreateParams = parse(params)?;
            ok(orchestrator.pal_draft_create(p).await.map_err(pal_anyhow)?)
        }
        PalsHeartbeat::NAME => {
            let p: PalsHeartbeatParams = parse(params)?;
            ok(orchestrator.pals().heartbeat_action(p).map_err(pal_err)?)
        }
        PalsLearningGet::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(orchestrator.pal_learning_get(p.pal_id).map_err(pal_anyhow)?)
        }
        PalsLearningSet::NAME => {
            let p: PalsLearningSetParams = parse(params)?;
            ok(orchestrator.pal_learning_set(p).map_err(pal_anyhow)?)
        }
        PalsLearningRun::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(orchestrator.pal_learning_run_now(p.pal_id).map_err(pal_anyhow)?)
        }
        _ => Err(pal_err(crate::pals::PalError::Invalid(format!("unknown method {method}")))),
    }
}
