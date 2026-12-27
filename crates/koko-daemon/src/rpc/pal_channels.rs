use super::*;
use crate::pals::PalError;

/// Koko Pals chat apps (#248): connections to Slack, Telegram and Discord. Pals live in
/// free chat, so a client restricted to some projects needs free chat among them. Tokens
/// go in through `set_secrets` and never come back out.
pub(super) async fn dispatch_part_pal_channels(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    if !method.starts_with("pals.channels.") {
        return Ok(Value::Null);
    }
    let params = slot.take().unwrap_or_default();
    if ctx.principal.allowed_projects.is_some() {
        require_project(&ctx.principal, free_chat_project_id())?;
    }
    let pals = state.orchestrator.pals();
    match method {
        PalChannelsList::NAME => {
            let p: PalChannelsListParams = parse(params)?;
            ok(PalChannelsListResult { channels: pals.channel_list(p.pal_id).map_err(pal_err)? })
        }
        PalChannelsCreate::NAME => {
            let p: PalChannelsCreateParams = parse(params)?;
            ok(pals.channel_create(p).map_err(pal_err)?)
        }
        PalChannelsUpdate::NAME => {
            let p: PalChannelsUpdateParams = parse(params)?;
            ok(pals.channel_update(p).map_err(pal_err)?)
        }
        PalChannelsDelete::NAME => {
            let p: PalChannelIdParams = parse(params)?;
            pals.channel_delete(p.channel_id).map_err(pal_err)?;
            ok(Empty {})
        }
        PalChannelsTest::NAME => {
            let p: PalChannelIdParams = parse(params)?;
            ok(state.orchestrator.pal_channel_test(p.channel_id).await.map_err(pal_anyhow)?)
        }
        PalChannelsSetSecrets::NAME => {
            let p: PalChannelsSetSecretsParams = parse(params)?;
            ok(pals.channel_set_secrets(p.channel_id, p.bot_token.as_deref(), p.app_token.as_deref()).map_err(pal_err)?)
        }
        _ => {
            *slot = Some(params);
            Ok(Value::Null)
        }
    }
}

fn pal_err(error: PalError) -> RpcError {
    match error {
        PalError::NotFound(detail) => RpcError::new(codes::NOT_FOUND, detail),
        PalError::Conflict(detail) => RpcError::new(codes::CONFLICT, detail),
        PalError::Invalid(detail) => RpcError::new(codes::INVALID_PARAMS, detail),
        PalError::Internal(detail) => RpcError::internal(detail),
    }
}

fn pal_anyhow(error: anyhow::Error) -> RpcError {
    match error.downcast::<PalError>() {
        Ok(error) => pal_err(error),
        Err(error) => bad(error),
    }
}
