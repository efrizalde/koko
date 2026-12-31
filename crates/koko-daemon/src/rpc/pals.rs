use super::*;
use crate::pal_memory::MemoryError;
use crate::pals::PalError;

/// Koko Pals and their memory (#248). Pals live in free chat, so a client restricted to
/// some projects needs free chat among them.
pub(super) async fn dispatch_part_pals(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    if !(method.starts_with("pals.") || method.starts_with("memory.")) || method.starts_with("pals.channels.") {
        return Ok(Value::Null);
    }
    let params = slot.take().unwrap_or_default();
    // A project's memory asks for that project, not for free chat, where Pals live.
    if let Some(project_id) = super::project_memory::project_of(method, &params) {
        return super::project_memory::dispatch(state, ctx, method, project_id, params).await;
    }
    if method == MemoryScopes::NAME && !ctx.principal.allows_project(free_chat_project_id()) {
        return ok(MemoryScopesResult { scopes: super::project_memory::scopes(state, ctx).await? });
    }
    if ctx.principal.allowed_projects.is_some() {
        require_project(&ctx.principal, free_chat_project_id())?;
    }
    let pals = state.orchestrator.pals();
    match method {
        PalsList::NAME => {
            let mut result = pals.list().map_err(pal_err)?;
            result.active_consultations = state.orchestrator.active_pal_consultations(&ctx.principal).map_err(internal)?;
            ok(result)
        }
        PalsGet::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(pals.get(p.pal_id).map_err(pal_err)?)
        }
        PalsCreate::NAME => {
            let p: PalsCreateParams = parse(params)?;
            ok(pals.create(p).map_err(pal_err)?)
        }
        PalsUpdate::NAME => {
            let p: PalsUpdateParams = parse(params)?;
            let pal = pals.update(p).map_err(pal_err)?;
            state.orchestrator.pal_model_changed();
            ok(pal)
        }
        PalsSetFlags::NAME => {
            let p: PalsSetFlagsParams = parse(params)?;
            ok(pals.set_flags(p.pal_id, p.hidden, p.pinned).map_err(pal_err)?)
        }
        PalsLifecycle::NAME => {
            let p: PalsLifecycleParams = parse(params)?;
            ok(state.orchestrator.pal_lifecycle(p.pal_id, p.action).await.map_err(pal_anyhow)?)
        }
        PalsDuplicate::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(pals.duplicate(p.pal_id).map_err(pal_err)?)
        }
        PalsDelete::NAME => {
            let p: PalsDeleteParams = parse(params)?;
            state.orchestrator.pal_delete(p).await.map_err(pal_anyhow)?;
            ok(Empty {})
        }
        PalsOpen::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(state.orchestrator.pal_open(p.pal_id).await.map_err(pal_anyhow)?)
        }
        PalsVersions::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(PalVersionsResult { versions: pals.versions(p.pal_id).map_err(pal_err)? })
        }
        PalsAvatarGet::NAME => {
            let p: PalIdParams = parse(params)?;
            ok(pals.avatar(p.pal_id).map_err(pal_err)?)
        }
        PalsAvatarSet::NAME => {
            let p: PalsAvatarSetParams = parse(params)?;
            ok(pals.set_avatar(p.pal_id, p.expected_version, &p.mime, &p.data_base64).map_err(pal_err)?)
        }
        PalGroupsList::NAME => ok(state.orchestrator.pal_groups_list().map_err(pal_anyhow)?),
        PalGroupsCreate::NAME => {
            let p: PalGroupsCreateParams = parse(params)?;
            ok(pals.group_create(p).map_err(pal_err)?)
        }
        PalGroupsUpdate::NAME => {
            let p: PalGroupsUpdateParams = parse(params)?;
            ok(state.orchestrator.pal_group_update(p).await.map_err(pal_anyhow)?)
        }
        PalGroupsDelete::NAME => {
            let p: PalGroupIdParams = parse(params)?;
            state.orchestrator.pal_group_delete(p.group_id).await.map_err(pal_anyhow)?;
            ok(Empty {})
        }
        PalGroupsMessages::NAME => {
            let p: PalGroupsMessagesParams = parse(params)?;
            ok(pals.group_messages(&p).map_err(pal_err)?)
        }
        PalGroupsSend::NAME => {
            let p: PalGroupsSendParams = parse(params)?;
            ok(state.orchestrator.pal_group_send(p).await.map_err(pal_anyhow)?)
        }
        PalGroupsContinue::NAME => {
            let p: PalGroupIdParams = parse(params)?;
            ok(state.orchestrator.pal_group_continue(p.group_id).await.map_err(pal_anyhow)?)
        }
        PalGroupsStop::NAME => {
            let p: PalGroupIdParams = parse(params)?;
            ok(state.orchestrator.pal_group_stop(p.group_id).await.map_err(pal_anyhow)?)
        }
        MemoryScopes::NAME => {
            let mut scopes = pals.memory_scopes().map_err(pal_err)?;
            scopes.extend(super::project_memory::scopes(state, ctx).await?);
            ok(MemoryScopesResult { scopes })
        }
        MemoryList::NAME => {
            let p: MemoryListParams = parse(params)?;
            ok(MemoryListResult { entries: pals.memory().list(p.scope).map_err(memory_err)? })
        }
        MemoryRead::NAME => {
            let p: MemoryReadParams = parse(params)?;
            ok(pals.memory().read(p.scope, &p.name).map_err(memory_err)?)
        }
        MemorySearch::NAME => {
            let p: MemorySearchParams = parse(params)?;
            let scopes = match p.scope {
                Some(scope) => vec![scope],
                None => {
                    let mut scopes = vec![MemoryScope::User];
                    scopes.extend(pals.list().map_err(pal_err)?.pals.into_iter().map(|pal| MemoryScope::Pal { pal_id: pal.id }));
                    scopes
                }
            };
            let limit = p.limit.unwrap_or(20).clamp(1, 100) as usize;
            ok(MemorySearchResult { hits: pals.memory().search(&scopes, &p.query, limit).map_err(memory_err)? })
        }
        MemoryUpdate::NAME => {
            let p: MemoryUpdateParams = parse(params)?;
            ok(pals.memory().update_from_user(p).map_err(memory_err)?)
        }
        MemoryDelete::NAME => {
            let p: MemoryDeleteParams = parse(params)?;
            pals.memory().delete(p.scope, &p.name, p.expected_updated_at, p.force).map_err(memory_err)?;
            ok(Empty {})
        }
        MemoryClear::NAME => {
            let p: MemoryClearParams = parse(params)?;
            if !p.confirm {
                return Err(RpcError::invalid_params("confirm to clear every entry in this memory"));
            }
            pals.memory().clear(p.scope).map_err(memory_err)?;
            ok(Empty {})
        }
        _ => {
            *slot = Some(params);
            Ok(Value::Null)
        }
    }
}

pub(super) fn pal_err(error: PalError) -> RpcError {
    match error {
        PalError::NotFound(detail) => RpcError::new(codes::NOT_FOUND, detail),
        PalError::Conflict(detail) => RpcError::new(codes::CONFLICT, detail),
        PalError::Invalid(detail) => RpcError::new(codes::INVALID_PARAMS, detail),
        PalError::Internal(detail) => RpcError::internal(detail),
    }
}

/// A Pal operation that also touched threads: a Pal error keeps its code, a thread
/// error says what went wrong the usual way.
pub(super) fn pal_anyhow(error: anyhow::Error) -> RpcError {
    match error.downcast::<PalError>() {
        Ok(error) => pal_err(error),
        Err(error) => bad(error),
    }
}

pub(super) fn memory_err(error: MemoryError) -> RpcError {
    let code = match error {
        MemoryError::NotFound(_) => codes::NOT_FOUND,
        MemoryError::Conflict(_) | MemoryError::AlreadyExists(_) => codes::CONFLICT,
        MemoryError::Invalid(_) | MemoryError::Refused(_) => codes::INVALID_PARAMS,
        MemoryError::Io(_) => codes::INTERNAL_ERROR,
    };
    RpcError::new(code, error.detail().to_owned())
}
