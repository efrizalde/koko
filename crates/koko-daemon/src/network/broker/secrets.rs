use super::*;
// ---- pushed keys ----

/// The environment variable a pushed provider key belongs to: `provider.<kind>.<ENV>` where `ENV` is one
/// of the harness' credential variables. Nothing else is accepted, so a push cannot set `LD_PRELOAD`.
fn pushed_env_target(name: &str) -> Option<(ProviderKind, String)> {
    let rest = name.strip_prefix("provider.")?;
    ProviderKind::ALL.into_iter().find_map(|kind| {
        let env = rest.strip_prefix(kind.as_str())?.strip_prefix('.')?;
        crate::provider_accounts::credential_keys(kind).contains(&env).then(|| (kind, env.to_string()))
    })
}

/// `peer.secrets.put` on the target: store the sealed value and wire its reference into the harness' env.
pub fn serve_secrets_put(state: &AppState, from: &str, params: PeerSecretsPutParams) -> Result<(), RpcError> {
    if !state.network.policy_scopes(from).contains(&Scope::MachineSecrets) {
        return Err(RpcError::forbidden("machine:secrets"));
    }
    let Some((kind, env)) = pushed_env_target(&params.name) else {
        return Err(RpcError::invalid_params("pushed secrets must target a known provider credential"));
    };
    if let Some(existing) = state.settings.get().providers.get(&kind).and_then(|provider| provider.env.get(&env))
        && !existing.is_empty()
        && crate::secret_store::parse_reference(existing).is_none()
    {
        return Err(RpcError::new(
            codes::CONFLICT,
            format!("refusing to overwrite local plaintext credential '{env}' for {} with a pushed key", kind.display_name()),
        ));
    }
    let membership = state.network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
    let store = crate::secret_store::store_of(state)
        .map_err(|error| RpcError::new(codes::NOT_AVAILABLE, format!("This machine's secret store is not available: {error:#}")))?;
    let this = membership.machine_id();
    let sealed = crate::secret_store::SealedSecret { name: params.name.clone(), sealed: params.sealed };
    store.put_sealed(&membership.keys(), &sealed, from, &this).map_err(|error| RpcError::invalid_params(format!("{error:#}")))?;
    let reference = crate::secret_store::reference(&params.name);
    state
        .settings
        .update(|current| {
            let mut next = current.clone();
            next.providers.entry(kind).or_default().env.insert(env, reference);
            Some((next, ()))
        })
        .map_err(RpcError::internal)?;
    tracing::info!(target: TARGET, machine = from, "stored a pushed key");
    Ok(())
}

/// `secrets.push`: seal the stored value to each member and deliver it, or queue the sealed blob.
pub async fn push_secret(state: &AppState, params: SecretsPushParams) -> Result<SecretsPushResult, RpcError> {
    let hub = state
        .orchestrator
        .remote_hub()
        .cloned()
        .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))?;
    let membership = state
        .network
        .membership()
        .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))?;
    let store = crate::secret_store::store_of(state)
        .map_err(|error| RpcError::new(codes::NOT_AVAILABLE, format!("This machine's secret store is not available: {error:#}")))?;
    if !store.contains(&params.name).map_err(RpcError::internal)? {
        return Err(RpcError::not_found("secret"));
    }
    let me = membership.machine_id();
    let projection = membership.projection();
    let members: Vec<MemberView> = hub.members().into_iter().filter(|member| !member.is_self).collect();
    let chosen: Vec<MemberView> = if params.machines.is_empty() {
        members
    } else {
        let mut chosen = Vec::new();
        for query in &params.machines {
            let target = hub.resolve(query).map_err(|reason| RpcError::new(codes::NOT_FOUND, reason))?;
            if let Some(member) = members.iter().find(|member| member.id == target.id)
                && !chosen.iter().any(|known: &MemberView| known.id == member.id)
            {
                chosen.push(member.clone());
            }
        }
        chosen
    };
    let mut result = SecretsPushResult::default();
    for member in chosen {
        let row =
            |state, detail: Option<String>| SecretsPushMachine { machine_id: member.id.clone(), name: member.name.clone(), state, detail };
        if !member.features.is_empty() && !member.features.iter().any(|feature| feature == features::SECRETS_STORE_V1) {
            result.machines.push(row(SecretsPushState::Refused, Some(format!("{} needs a newer Koko to take pushed keys.", member.name))));
            continue;
        }
        let Some(entry) = projection.entry(&member.id).filter(|entry| entry.removed.is_none()) else { continue };
        let sealed = store
            .seal_for_machine(&params.name, &entry.descriptor.sealing_key, &me, &member.id)
            .map_err(|error| RpcError::internal(format!("{error:#}")))?;
        let put = PeerSecretsPutParams { name: sealed.name, sealed: sealed.sealed };
        let payload = serde_json::to_value(&put).map_err(RpcError::internal)?;
        match hub.call(&member.id, PeerSecretsPut::NAME, payload.clone()).await {
            Ok(_) => result.machines.push(row(SecretsPushState::Delivered, None)),
            Err(CallFailure::Remote(error)) if error.code != codes::INTERNAL_ERROR && error.code != codes::THREAD_BUSY => {
                result.machines.push(row(SecretsPushState::Refused, Some(error.message)));
            }
            Err(_) => {
                // Offline (or briefly busy): the sealed blob waits in the outbox. The value is not in it in the clear.
                crate::network::outbox::enqueue(
                    state,
                    OutboxEnqueueParams {
                        target: member.id.clone(),
                        operation: OutboxOp { kind: OutboxKind::SecretsPut, payload, operation_id: None },
                    },
                )?;
                result.machines.push(row(SecretsPushState::Queued, None));
            }
        }
    }
    Ok(result)
}

/// The outbox worker's delivery of a queued `secrets_put`.
pub async fn deliver_secrets_put(state: &AppState, item: &OutboxItem) -> crate::orchestrator::remote_delegation::Delivery {
    use crate::orchestrator::remote_delegation::Delivery;
    let Some(hub) = state.orchestrator.remote_hub().cloned() else {
        return Delivery::Failed("This daemon cannot reach other machines.".into());
    };
    if serde_json::from_value::<PeerSecretsPutParams>(item.payload.clone()).is_err() {
        return Delivery::Failed("The queued key is unreadable.".into());
    }
    match hub.call(&item.target, PeerSecretsPut::NAME, item.payload.clone()).await {
        Ok(value) => Delivery::Delivered(value),
        Err(CallFailure::Offline(reason)) => Delivery::Retry(reason),
        Err(CallFailure::Gone(reason)) => Delivery::Failed(reason),
        Err(CallFailure::Remote(error)) => match error.code {
            codes::METHOD_NOT_FOUND => {
                Delivery::Retry("That machine needs a newer Koko to take pushed keys. Update it from Settings → Machines.".into())
            }
            codes::INTERNAL_ERROR | codes::THREAD_BUSY | codes::NOT_AVAILABLE => Delivery::Retry(error.message),
            _ => Delivery::Failed(error.message),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_harness_credential_variable_can_be_wired_by_a_push() {
        assert_eq!(pushed_env_target("provider.cursor.CURSOR_API_KEY"), Some((ProviderKind::Cursor, "CURSOR_API_KEY".into())));
        assert_eq!(pushed_env_target("provider.opencode.OPENAI_API_KEY"), Some((ProviderKind::Opencode, "OPENAI_API_KEY".into())));
        assert_eq!(pushed_env_target("provider.pi.LD_PRELOAD"), None);
        assert_eq!(pushed_env_target("provider.cursor.OPENAI_API_KEY"), None);
        assert_eq!(pushed_env_target("notes.token"), None);
    }
}
