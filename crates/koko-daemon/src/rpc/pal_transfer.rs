use super::*;
use crate::pals::PalError;

/// Pal packages and moving a Pal to another computer (#248). Pals live in free chat, so a
/// client restricted to some projects needs free chat among them.
pub(super) async fn dispatch_part_pal_transfer(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    if !matches!(
        method,
        PalsPackagesExport::NAME | PalsPackagesInspect::NAME | PalsPackagesInstall::NAME | PalsPackagesUpdate::NAME | PalsMove::NAME
    ) {
        return Ok(Value::Null);
    }
    let params = slot.take().unwrap_or_default();
    if ctx.principal.allowed_projects.is_some() {
        require_project(&ctx.principal, free_chat_project_id())?;
    }
    let orchestrator = &state.orchestrator;
    match method {
        PalsPackagesExport::NAME => ok(orchestrator.pal_package_export(parse(params)?).map_err(transfer_err)?),
        PalsPackagesInspect::NAME => {
            let p: PalsPackagesInspectParams = parse(params)?;
            ok(orchestrator.pals().inspect_package(&p.package).map_err(|error| transfer_err(error.into()))?)
        }
        PalsPackagesInstall::NAME => ok(orchestrator.pal_package_install(parse(params)?).await.map_err(transfer_err)?),
        PalsPackagesUpdate::NAME => ok(orchestrator.pal_package_update(parse(params)?).await.map_err(transfer_err)?),
        _ => ok(orchestrator.pal_move(parse(params)?).await.map_err(transfer_err)?),
    }
}

/// A Pal error keeps its code; anything else says what went wrong the usual way.
fn transfer_err(error: anyhow::Error) -> RpcError {
    match error.downcast::<PalError>() {
        Ok(PalError::NotFound(detail)) => RpcError::new(codes::NOT_FOUND, detail),
        Ok(PalError::Conflict(detail)) => RpcError::new(codes::CONFLICT, detail),
        Ok(PalError::Invalid(detail)) => RpcError::new(codes::INVALID_PARAMS, detail),
        Ok(PalError::Internal(detail)) => RpcError::internal(detail),
        Err(error) => bad(error),
    }
}
