//! One pairing, every machine (design §3.4): a client that paired with member A asks A for a
//! device token for machine B. A asks B over their session (`peer.client_token.mint`); B mints the
//! token and returns it **sealed to A's key**, so a relay in between cannot read it; A opens it and
//! hands it to the client over the client's authenticated socket.
//!
//! A token keeps the device it first named and the machines its authority came through
//! (`issued_via` and `issued_lineage`), so removing any of them, or revoking the device, reaches
//! every token minted from it, however many hops or self-grants later.
//!
//! Revoking a device on any member writes the `device.<id>.revoked` register, which syncs with the
//! membership set: a member that was offline revokes the device's tokens when it next syncs, and no
//! member mints for a revoked device again. `peer.device.revoke` still tells connected members at once.

use std::net::IpAddr;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, Utc};
use koko_protocol::methods::{PeerClientTokenMint, PeerDeviceRevoke};
use koko_protocol::{
    ClientRole, NetworkClientGrantParams, NetworkClientGrantResult, PeerClientTokenMintParams, PeerClientTokenMintResult,
    PeerDeviceRevokeParams, Route, RouteKind, RpcError, Scope, codes,
};
use uuid::Uuid;

use super::peers::PeerLink;
use super::{Network, TARGET};
use crate::auth::Principal;
use crate::state::AppState;

const MAX_DEVICE_ID: usize = 80;
const MAX_LABEL: usize = 200;
/// More hops than any real chain of members; a longer lineage is refused rather than cut.
const MAX_LINEAGE: usize = 32;

fn valid_device_id(device_id: &str) -> bool {
    !device_id.is_empty()
        && device_id.len() <= MAX_DEVICE_ID
        && device_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
}

/// The sealed-box context: the token is for one client device, minted by one machine for one other.
fn context(from: &str, to: &str, device_id: &str) -> Vec<u8> {
    format!("koko-client-token-v1\0{from}\0{to}\0{device_id}").into_bytes()
}

/// A label without a "(via …)" suffix, so a token minted through two hops is still named once.
fn base_label(label: &str) -> &str {
    let mut label = label.trim();
    while let Some(at) = label.rfind(" (via ") {
        if !label.ends_with(')') {
            break;
        }
        label = label[..at].trim_end();
    }
    if label.is_empty() { "paired device" } else { label }
}

fn clip(text: &str, max: usize) -> String {
    koko_store::text::grapheme_prefix(text, max).to_string()
}

/// A new id for a device whose old id was revoked: a phone paired again after its revocation keeps
/// sending the id it saved, and the token it pairs with names this one instead.
fn fresh_device_id(revoked: &str) -> String {
    let suffix = Uuid::now_v7().simple().to_string();
    format!("{}.{}", clip(revoked, MAX_DEVICE_ID - 9), &suffix[suffix.len() - 8..])
}

/// The machines a token's authority came through: those before the machine that asked for it,
/// then that machine.
fn ancestry(origin: &koko_store::TokenOrigin) -> Vec<String> {
    let mut lineage = Vec::new();
    for machine in origin.lineage.iter().chain(origin.issued_via.iter()) {
        if !lineage.contains(machine) {
            lineage.push(machine.clone());
        }
    }
    lineage
}

fn intersect_client_scopes(scopes: &[Scope], cap: &[Scope]) -> Vec<Scope> {
    let mut out = Vec::new();
    for scope in scopes {
        if ClientRole::Admin.scopes().contains(scope) && cap.contains(scope) && !out.contains(scope) {
            out.push(*scope);
        }
    }
    out
}

fn infer_role(scopes: &[Scope], explicit: Option<ClientRole>) -> ClientRole {
    if let Some(role) = explicit {
        return role;
    }
    if scopes.contains(&Scope::NetworkAdmin) || scopes.contains(&Scope::AccountsWrite) {
        ClientRole::Admin
    } else if scopes.contains(&Scope::TerminalOperate) {
        ClientRole::Operator
    } else if scopes.contains(&Scope::OrchestrationOperate) {
        ClientRole::Agent
    } else {
        ClientRole::Viewer
    }
}

/// Make a device token on this machine for a client. Any older token this machine issued to the
/// same device for the same requester goes, so a client that asks again holds one.
#[allow(clippy::too_many_arguments)]
fn mint_local(
    state: &AppState,
    device_id: &str,
    label: &str,
    via: Option<&str>,
    lineage: &[String],
    scopes: &[Scope],
    role: Option<ClientRole>,
    expires_at: Option<DateTime<Utc>>,
    allowed_machines: Option<&[String]>,
    allowed_projects: Option<&[String]>,
) -> Result<(String, Vec<Scope>), RpcError> {
    let store = &state.store;
    let internal = |error: anyhow::Error| RpcError::internal(format!("{error:#}"));
    if let Some(via) = via {
        for id in store.tokens_revoke_device_via(device_id, via).map_err(internal)? {
            let _ = state.revoked_tokens.send(id);
            state.step_up.revoke(id);
        }
    }
    let token = crate::auth::generate();
    let id = Uuid::now_v7();
    let role_cap = role.map(|role| role.scopes()).unwrap_or(ClientRole::Admin.scopes());
    let scopes = intersect_client_scopes(scopes, role_cap);
    let label = if crate::auth::is_reserved_label(label) { "paired device" } else { label };
    store
        .token_insert_with(
            id,
            &crate::auth::hash(&token),
            &clip(label, MAX_LABEL),
            &scopes,
            role,
            expires_at,
            allowed_machines,
            allowed_projects,
        )
        .map_err(internal)?;
    store.token_set_device(id, device_id, via, lineage).map_err(internal)?;
    Ok((token, scopes))
}

/// `network.client_grant`: a device token for `machine_id`, for the client `principal`.
pub async fn grant(
    state: &AppState,
    principal: &Principal,
    params: NetworkClientGrantParams,
) -> Result<NetworkClientGrantResult, RpcError> {
    if principal.is_expired() {
        return Err(RpcError::new(codes::UNAUTHORIZED, "Device token expired."));
    }
    if !principal.allows_machine(&params.machine_id) {
        return Err(RpcError::forbidden("machine access restricted"));
    }
    let network = &state.network;
    let membership =
        network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))?;
    if !valid_device_id(&params.device_id) {
        return Err(RpcError::invalid_params("device_id is 1 to 80 letters, digits or - _ . :"));
    }
    let projection = membership.projection();
    let me = membership.machine_id();
    let Some(entry) = projection.entry(&params.machine_id).filter(|entry| entry.removed.is_none()) else {
        return Err(RpcError::not_found("machine"));
    };
    let origin = state.store.token_origin(principal.token_id).map_err(RpcError::internal)?.unwrap_or_default();
    // The device that is asking is now a known device on this machine too, so revoking it here
    // reaches the tokens minted elsewhere for it. A token speaks for the device it first named and
    // no other, so a token cannot mint for a new id that revoking the old one would miss.
    let device_id = match origin.device_id.clone() {
        Some(device_id) => device_id,
        None => {
            let wanted =
                if projection.is_device_revoked(&params.device_id) { fresh_device_id(&params.device_id) } else { params.device_id.clone() };
            state.store.token_claim_device(principal.token_id, &wanted).map_err(RpcError::internal)?.unwrap_or(wanted)
        }
    };
    if projection.is_device_revoked(&device_id) {
        return Err(RpcError::new(codes::FORBIDDEN, "This device was revoked. Pair it again to connect."));
    }
    // A token minted from this one keeps where this one came from, so removing any machine on the
    // way revokes it as well.
    let lineage = ancestry(&origin);
    if lineage.iter().any(|machine| projection.is_removed(machine)) {
        return Err(RpcError::new(codes::FORBIDDEN, "This device's access came through a removed machine. Pair it again to connect."));
    }
    let mut requested_scopes = intersect_client_scopes(&principal.scopes, ClientRole::Admin.scopes());
    let role = infer_role(&requested_scopes, principal.role);
    requested_scopes.retain(|scope| role.scopes().contains(scope));
    let my_name = projection.entry(&me).map(|entry| entry.descriptor.name.clone()).unwrap_or_else(|| "this machine".into());
    let label = format!("{} (via {})", base_label(&principal.label), my_name);
    let (token, scopes) = if params.machine_id == me {
        mint_local(
            state,
            &device_id,
            &label,
            None,
            &lineage,
            &requested_scopes,
            Some(role),
            principal.expires_at,
            principal.allowed_machines.as_deref(),
            principal.allowed_projects.as_deref(),
        )?
    } else {
        if entry.paused {
            return Err(RpcError::new(codes::NOT_AVAILABLE, format!("{} is paused. Resume it to connect.", entry.descriptor.name)));
        }
        let link = network.peers.link(&params.machine_id).ok_or_else(|| {
            RpcError::new(
                codes::NOT_AVAILABLE,
                format!("{} is not connected to this machine right now. Try again when it is online.", entry.descriptor.name),
            )
        })?;
        let minted = link
            .call::<PeerClientTokenMint>(PeerClientTokenMintParams {
                device_id: device_id.clone(),
                label: clip(&label, MAX_LABEL),
                lineage: lineage.clone(),
                scopes: Some(requested_scopes.clone()),
                // Older peers cannot decode Agent; explicit scopes carry the same authority.
                role: Some(role).filter(|role| *role != ClientRole::Agent),
                expires_at: principal.expires_at,
                allowed_machines: principal.allowed_machines.clone(),
                allowed_projects: principal.allowed_projects.clone(),
            })
            .await?;
        let sealed = B64.decode(&minted.sealed_token).map_err(|_| RpcError::internal("the machine returned a token that is not sealed"))?;
        let plain =
            crate::secret_store::open(&membership.keys(), &context(&params.machine_id, &me, &device_id), &sealed).map_err(|error| {
                RpcError::internal(format!("could not open the token {} sealed for this machine: {error:#}", entry.descriptor.name))
            })?;
        let token = String::from_utf8(plain).map_err(|_| RpcError::internal("the sealed token is not text"))?;
        let scopes = intersect_client_scopes(&minted.scopes, &requested_scopes);
        (token, scopes)
    };
    tracing::info!(target: TARGET, machine = %params.machine_id, "issued a client token for another machine");
    Ok(NetworkClientGrantResult {
        token,
        scopes,
        routes: routes(state, &params.machine_id).await,
        signing_key: Some(entry.descriptor.signing_key.clone()),
    })
}

/// `peer.client_token.mint`: member A asks this machine for a token for one of A's clients; the
/// answer is sealed to A's sealing key, which the membership set holds. A paused member mints
/// nothing (it keeps operation sync only, §2.5), and nobody mints for a revoked device or from
/// authority that came through a removed machine.
pub fn mint_for_peer(state: &AppState, link: &PeerLink, params: PeerClientTokenMintParams) -> Result<PeerClientTokenMintResult, RpcError> {
    let network = &state.network;
    let membership = network.membership().ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "no network"))?;
    if !valid_device_id(&params.device_id) {
        return Err(RpcError::invalid_params("device_id is 1 to 80 letters, digits or - _ . :"));
    }
    if params.expires_at.is_some_and(|exp| exp <= Utc::now()) {
        return Err(RpcError::invalid_params("token already expired"));
    }
    let projection = membership.projection();
    let requester =
        projection.entry(&link.machine_id).filter(|entry| entry.removed.is_none()).ok_or_else(|| RpcError::forbidden("machine:peer"))?;
    if requester.paused {
        return Err(RpcError::new(
            codes::FORBIDDEN,
            format!("{} is paused. Resume it to connect its devices here.", requester.descriptor.name),
        ));
    }
    if projection.is_device_revoked(&params.device_id) {
        return Err(RpcError::new(codes::FORBIDDEN, "That device was revoked."));
    }
    let me = membership.machine_id();
    if params.allowed_machines.as_ref().is_some_and(|allowed| !allowed.iter().any(|m| m == &me)) {
        return Err(RpcError::forbidden("machine access restricted"));
    }
    let mut lineage: Vec<String> = Vec::new();
    for machine in params.lineage {
        if projection.is_removed(&machine) {
            return Err(RpcError::new(codes::FORBIDDEN, "That device's access came through a removed machine."));
        }
        if machine != link.machine_id && machine != me && !lineage.contains(&machine) {
            lineage.push(machine);
        }
    }
    if lineage.len() > MAX_LINEAGE {
        return Err(RpcError::invalid_params("lineage is too long"));
    }
    let sealing_key: [u8; 32] = B64
        .decode(&requester.descriptor.sealing_key)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| RpcError::internal("the requesting machine's sealing key is not valid"))?;

    // Cap minted scopes:
    // - Absent `scopes` & absent `role` defaults to the least-privilege Agent role.
    // - Explicit `scopes` / `role` never exceed `ClientRole::Admin.scopes()` (never `access:*` or `machine:*`)
    //   and are intersected with `role.scopes()` when `role` is provided.
    let role_cap = params.role.map(|r| r.scopes()).unwrap_or(if params.scopes.is_some() {
        ClientRole::Admin.scopes()
    } else {
        ClientRole::Agent.scopes()
    });
    let mut wanted_scopes = match params.scopes.as_deref() {
        Some(requested) => intersect_client_scopes(requested, role_cap),
        None => role_cap.to_vec(),
    };
    // A daemon from before `accounts:write` can't read a scope list naming it, and would lose this machine.
    let understands = network
        .peers
        .status(&link.machine_id)
        .presence
        .is_some_and(|presence| presence.features.iter().any(|feature| feature == koko_protocol::features::ACCOUNTS_WRITE_V1));
    if !understands {
        wanted_scopes.retain(|scope| *scope != Scope::AccountsWrite);
    }
    let effective_role = Some(infer_role(&wanted_scopes, params.role));
    let (token, scopes) = mint_local(
        state,
        &params.device_id,
        &params.label,
        Some(&link.machine_id),
        &lineage,
        &wanted_scopes,
        effective_role,
        params.expires_at,
        params.allowed_machines.as_deref(),
        params.allowed_projects.as_deref(),
    )?;
    let sealed = crate::secret_store::seal(&sealing_key, &context(&me, &link.machine_id, &params.device_id), token.as_bytes())
        .map_err(|error| RpcError::internal(format!("{error:#}")))?;
    tracing::info!(target: TARGET, machine = %link.machine_id, "minted a client token for another machine");
    Ok(PeerClientTokenMintResult { sealed_token: B64.encode(sealed), scopes })
}

/// Revoke every token of a device on this machine and close its sockets. Returns how many.
pub fn revoke_device_local(state: &AppState, device_id: &str) -> usize {
    match state.store.tokens_revoke_device(device_id) {
        Ok(ids) => {
            for id in &ids {
                let _ = state.revoked_tokens.send(*id);
                state.step_up.revoke(*id);
                state.previews.revoke_principal(*id);
                state.network.pages.revoke_principal(*id);
            }
            ids.len()
        }
        Err(error) => {
            tracing::warn!(target: TARGET, %error, "could not revoke a device's tokens");
            0
        }
    }
}

/// Revoke a device here and on every member: the `device.<id>.revoked` register reaches members
/// that are offline when they next sync, and `peer.device.revoke` tells the connected ones at once.
pub async fn revoke_device_everywhere(state: &AppState, device_id: &str) {
    revoke_device_local(state, device_id);
    if let Some(membership) = state.network.membership()
        && membership.has_network()
        && !membership.projection().is_device_revoked(device_id)
    {
        match membership.set(&super::ops::revoked_device_register(device_id), serde_json::Value::Bool(true)) {
            Ok(op) => state.network.publish_ops(vec![op]),
            Err(error) => tracing::warn!(target: TARGET, %error, "could not record a device revocation for the other machines"),
        }
    }
    for link in state.network.peers.links() {
        let device_id = device_id.to_string();
        tokio::spawn(async move {
            if let Err(error) = link.call::<PeerDeviceRevoke>(PeerDeviceRevokeParams { device_id }).await {
                tracing::debug!(target: TARGET, machine = %link.machine_id, %error.message, "could not fan out a device revocation");
            }
        });
    }
}

/// The ways to reach `machine_id` from a client of this machine (§3.4): a direct tailnet address,
/// and a relay through this machine when it holds a session to it.
pub async fn routes(state: &AppState, machine_id: &str) -> Vec<Route> {
    let network = &state.network;
    let Some(membership) = network.membership() else { return Vec::new() };
    let me = membership.machine_id();
    let projection = membership.projection();
    let Some(entry) = projection.entry(machine_id).filter(|entry| entry.removed.is_none()) else { return Vec::new() };
    let mut routes = Vec::new();
    if machine_id == me {
        for endpoint in crate::access::endpoints(state).await {
            let url = http_base(&endpoint);
            routes.push(Route { kind: kind_of(&url), url, via: None });
        }
        return routes;
    }
    let port = entry.descriptor.port.unwrap_or(koko_protocol::DEFAULT_PORT);
    if let Some(ip) = tailnet_ip_of(network, entry.descriptor.ts_node_id.as_deref()).await {
        routes.push(Route { kind: RouteKind::DirectTailnet, url: super::well_known::base_url(ip, port), via: None });
    }
    if projection.relays_between(&me, machine_id)
        && network.peers.link(machine_id).is_some()
        && let Some(own) = crate::access::endpoints(state).await.into_iter().next()
    {
        routes.push(Route { kind: RouteKind::Relay, url: format!("{}/relay/{machine_id}", http_base(&own)), via: Some(me) });
    }
    routes
}

async fn tailnet_ip_of(network: &Network, node_id: Option<&str>) -> Option<IpAddr> {
    let status = network.tailscale.status().await.ok()?;
    status.peer(node_id?)?.ip()
}

/// A route's base URL: `http`/`https`, no trailing `/ws` (the client derives the socket address).
fn http_base(endpoint: &str) -> String {
    let url = endpoint.trim_end_matches('/');
    let url = url.strip_suffix("/ws").unwrap_or(url);
    if let Some(rest) = url.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = url.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        url.to_string()
    }
}

fn kind_of(endpoint: &str) -> RouteKind {
    let host = endpoint.split("://").nth(1).unwrap_or(endpoint).split(['/', ':']).next().unwrap_or_default();
    match host.parse::<IpAddr>() {
        Ok(ip) if super::tailscale::plain_http_allowed(ip, false) => RouteKind::DirectTailnet,
        _ if host.ends_with(".ts.net") => RouteKind::DirectTailnet,
        _ => RouteKind::DirectAdvertised,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_ids_are_short_and_plain() {
        assert!(valid_device_id("3f6c1a2e-0b1d-4a52-9d0c-aaaaaaaaaaaa"));
        assert!(valid_device_id("phone:abc_1.2"));
        assert!(!valid_device_id(""));
        assert!(!valid_device_id("has space"));
        assert!(!valid_device_id(&"x".repeat(MAX_DEVICE_ID + 1)));
    }

    #[test]
    fn a_label_keeps_one_via_suffix() {
        assert_eq!(base_label("Phone (via Mac)"), "Phone");
        assert_eq!(base_label("Phone (via Mac) (via PC)"), "Phone");
        assert_eq!(base_label("Phone"), "Phone");
        assert_eq!(base_label("  "), "paired device");
        assert_eq!(base_label("Notes (draft)"), "Notes (draft)");
    }

    #[test]
    fn a_route_base_is_an_http_url_without_the_socket_path() {
        assert_eq!(http_base("ws://100.64.0.2:4173/ws"), "http://100.64.0.2:4173");
        assert_eq!(http_base("wss://mac.tail1234.ts.net/ws/"), "https://mac.tail1234.ts.net");
        assert_eq!(http_base("http://100.64.0.2:4173/"), "http://100.64.0.2:4173");
    }

    #[test]
    fn endpoints_are_classified_by_their_host() {
        assert_eq!(kind_of("http://100.64.0.2:4173"), RouteKind::DirectTailnet);
        assert_eq!(kind_of("https://mac.tail1234.ts.net"), RouteKind::DirectTailnet);
        assert_eq!(kind_of("https://box.example.com"), RouteKind::DirectAdvertised);
        assert_eq!(kind_of("http://192.168.1.4:4173"), RouteKind::DirectAdvertised);
    }
}
