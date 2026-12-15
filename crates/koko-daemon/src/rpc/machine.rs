use super::*;
/// The machine utilities (M4): sending files, forwarding ports. Its own slice so a lane that adds methods
/// elsewhere does not touch it.
pub(super) async fn dispatch_part_utilities(
    state: &AppState,
    ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        FilesSend::NAME => {
            let p: FilesSendParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            require_machine(state, &ctx.principal, &p.machine)?;
            ok(crate::network::files_push::send(state, p)?)
        }
        ClipboardSet::NAME => {
            let p: ClipboardSetParams = parse(params)?;
            let target = p.machine.as_deref().unwrap_or(&state.environment_id);
            require_machine(state, &ctx.principal, target)?;
            ok(crate::network::clipboard::handle_set(state, p).await?)
        }
        ClipboardGet::NAME => {
            let p: ClipboardGetParams = parse_or_default(params)?;
            let target = p.machine.as_deref().unwrap_or(&state.environment_id);
            require_machine(state, &ctx.principal, target)?;
            ok(crate::network::clipboard::handle_get(state, p).await?)
        }
        ClipboardStatusMethod::NAME => ok(crate::network::clipboard::status(state)),
        PortsForward::NAME => {
            let p: PortsForwardParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.machine)?;
            ok(crate::network::ports::forward(state, p).await?)
        }
        PortsList::NAME => {
            let mut res = crate::network::ports::list(state);
            if ctx.principal.allowed_machines.is_some() {
                res.forwards.retain(|f| ctx.principal.allows_machine(&f.machine_id));
            }
            ok(res)
        }
        PortsStop::NAME => {
            let p: PortsStopParams = parse(params)?;
            if let Some(mid) = crate::network::ports::machine_of(state, p.id) {
                require_machine(state, &ctx.principal, &mid)?;
            }
            let mut res = crate::network::ports::stop(state, p.id, &ctx.principal.label)?;
            if ctx.principal.allowed_machines.is_some() {
                res.forwards.retain(|f| ctx.principal.allows_machine(&f.machine_id));
            }
            ok(res)
        }
        PortsKeep::NAME => {
            let p: PortsKeepParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some() {
                for id in &p.ids {
                    if let Some(mid) = crate::network::ports::machine_of(state, *id) {
                        require_machine(state, &ctx.principal, &mid)?;
                    }
                }
            }
            ok(crate::network::ports::keep(state, p))
        }
        CleanupThread::NAME => {
            let p: CleanupThreadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::settle::thread_cleanup(state, p.thread_id).await.map_err(bad)?)
        }
        CleanupThreadStop::NAME => {
            let p: CleanupThreadStopParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::settle::stop_thread(state, p.thread_id, &p.pids).await.map_err(bad)?)
        }
        CleanupWorktrees::NAME => {
            let p: CleanupWorktreesParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(crate::settle::worktrees(state, p.project_id).await.map_err(bad)?)
        }
        CleanupWorktreeUsageMethod::NAME => {
            let p: CleanupWorktreeUsageParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                let Some(pid) = crate::settle::worktree_project(state, &p.path).await else {
                    return Err(RpcError::forbidden("project access restricted"));
                };
                require_project(&ctx.principal, pid)?;
            }
            ok(crate::settle::usage(state, &p.path, p.refresh).await.map_err(bad)?)
        }
        CleanupWorktreeClean::NAME => {
            let p: CleanupWorktreeCleanParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                let Some(pid) = crate::settle::worktree_project(state, &p.path).await else {
                    return Err(RpcError::forbidden("project access restricted"));
                };
                require_project(&ctx.principal, pid)?;
            }
            ok(crate::settle::clean(state, &p.path).await.map_err(bad)?)
        }
        // The MCP gateway (#201) is this machine's own: a token limited to some projects or machines
        // can neither read nor change it.
        McpGatewayGet::NAME
        | McpGatewaySetEnabled::NAME
        | McpGatewaySaveServer::NAME
        | McpGatewayRemoveServer::NAME
        | McpGatewayCheck::NAME
        | McpGatewayOperations::NAME
        | McpGatewayFound::NAME
            if ctx.principal.allowed_projects.is_some() || ctx.principal.allowed_machines.is_some() =>
        {
            Err(RpcError::forbidden("the MCP gateway needs full access to this machine"))
        }
        McpGatewayGet::NAME => ok(state.orchestrator.mcp_gateway().view()),
        McpGatewaySetEnabled::NAME => {
            let p: McpGatewaySetEnabledParams = parse(params)?;
            ok(state.orchestrator.mcp_gateway().set_enabled(p.enabled).await.map_err(bad)?)
        }
        McpGatewaySaveServer::NAME => {
            let p: McpGatewaySaveServerParams = parse(params)?;
            let found = p.found.as_ref().and_then(|r| crate::mcp_gateway::found::lookup(&state.settings.get(), r.harness, &r.name));
            ok(state.orchestrator.mcp_gateway().save_server(p, found.as_ref()).await.map_err(bad)?)
        }
        McpGatewayRemoveServer::NAME => {
            let p: McpGatewayServerRef = parse(params)?;
            ok(state.orchestrator.mcp_gateway().remove_server(&p.name).await.map_err(bad)?)
        }
        McpGatewayCheck::NAME => {
            let p: McpGatewayServerRef = parse(params)?;
            ok(state.orchestrator.mcp_gateway().check(&p.name).await.map_err(bad)?)
        }
        McpGatewayFound::NAME => {
            let found = crate::mcp_gateway::found::discover(&state.settings.get());
            ok(state.orchestrator.mcp_gateway().found(&found))
        }
        McpGatewayOperations::NAME => {
            let p: McpGatewayOperationsParams = parse_or_default(params)?;
            ok(state.orchestrator.mcp_gateway().operations(p).map_err(bad)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}
/// The login broker and pushed keys (S4). The logic is in `network/broker.rs`; these arms parse and answer.
pub(super) async fn dispatch_part_17(
    state: &AppState,
    _ctx: &ConnectionCtx,
    method: &str,
    slot: &mut Option<Value>,
) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    let broker = || {
        state
            .orchestrator
            .login_broker()
            .cloned()
            .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))
    };
    match method {
        LoginBrokerStatusMethod::NAME => ok(broker()?.status(state).await),
        LoginBrokerBind::NAME => ok(broker()?.bind(state, parse(params)?).await?),
        LoginBrokerSet::NAME => ok(crate::network::broker::set_broker(state, parse(params)?).await?),
        LoginBrokerRevoke::NAME => ok(broker()?.revoke(state, parse(params)?).await?),
        SecretsPush::NAME => ok(crate::network::broker::push_secret(state, parse(params)?).await?),
        // Daemon-to-daemon methods are answered on a session (`network::peers::dispatch`), never here.
        PeerLoginBorrow::NAME
        | PeerLoginPush::NAME
        | PeerLoginRelease::NAME
        | PeerLoginStatusMethod::NAME
        | PeerLoginReleaseAll::NAME
        | PeerLoginUsage::NAME
        | PeerSecretsPut::NAME => Err(RpcError::new(codes::NOT_AVAILABLE, format!("{method} is only available between machines."))),
        _ => Err(RpcError::method_not_found(method)),
    }
}
