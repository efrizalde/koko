use super::pals::pal_anyhow;
use super::*;

/// Pal group conversations (#248): plan actions and step edits.
pub(super) async fn dispatch_part_pal_group_conversations(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    if !matches!(method, PalGroupsPlanAct::NAME | PalGroupsPlanEdit::NAME) {
        return Ok(Value::Null);
    }
    let params = slot.take().unwrap_or_default();
    if ctx.principal.allowed_projects.is_some() {
        require_project(&ctx.principal, free_chat_project_id())?;
    }
    match method {
        PalGroupsPlanAct::NAME => {
            let p: PalGroupsPlanActParams = parse(params)?;
            ok(state.orchestrator.pal_group_plan_act(p).await.map_err(pal_anyhow)?)
        }
        PalGroupsPlanEdit::NAME => {
            let p: PalGroupsPlanEditParams = parse(params)?;
            ok(state.orchestrator.pal_group_plan_edit(p).await.map_err(pal_anyhow)?)
        }
        _ => {
            *slot = Some(params);
            Ok(Value::Null)
        }
    }
}
