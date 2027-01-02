use super::*;

/// Remote control of this computer (`screen.*`).
pub(super) async fn dispatch_part_screen(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    let caller = ctx.screen_caller();
    match method {
        ScreenStatusGet::NAME => ok(crate::screen::status(state, caller).await),
        ScreenAllow::NAME => ok(crate::screen::allow(state, caller, parse(params)?).await?),
        ScreenAnswerSend::NAME => ok(crate::screen::answer(state, caller, parse(params)?).await?),
        ScreenGrant::NAME => ok(crate::screen::grant(state, caller).await?),
        ScreenStart::NAME => ok(crate::screen::start(state, caller).await?),
        ScreenFrameGet::NAME => ok(crate::screen::frame(state, caller, parse(params)?).await?),
        ScreenInputSend::NAME => {
            crate::screen::input(state, caller, parse_typed(params)?).await?;
            ok(Empty {})
        }
        ScreenClipboard::NAME => ok(crate::screen::clipboard(state, caller, parse_typed(params)?).await?),
        ScreenStop::NAME => {
            crate::screen::stop(state, caller, parse(params)?)?;
            ok(Empty {})
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

/// `parse` for what someone typed or copied: the parser's own message could quote it.
fn parse_typed<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|_| RpcError::invalid_params("the event or text cannot be read"))
}
