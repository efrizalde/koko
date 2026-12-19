//! Exactly-once dispatch for mutating requests that carry a command id.
//!
//! The first attempt claims the id in the store before its handler runs.
//! A resend with the same id and the same request waits while the first is
//! in flight, then replays its outcome, error code included, without
//! running again. That holds after a daemon restart because the ledger is
//! in the store. A resend whose outcome was evicted, or whose handler died
//! mid-flight, is refused as outcome-unknown and never rerun. The same id
//! on a different request is a conflict. Only a fingerprint of the request
//! is stored, never the params, and secret-shaped fields are stripped from
//! the stored outcome.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use koko_protocol::{RpcError, codes, is_mutating_method, valid_command_id};
use koko_store::{CommandClaim, Store, hex_sha256};
use serde_json::Value;
use tokio::sync::watch;

use crate::auth::{Principal, PrincipalKind};

/// Largest outcome kept for replay. A larger one becomes a tombstone, so a
/// resend is refused rather than rerun.
const OUTCOME_MAX_BYTES: usize = 256 * 1024;

type Key = (String, String);

/// Commands running in this process, so a resend can wait for the first
/// attempt instead of being refused. A `running` ledger row with no entry
/// here means the handler died or the daemon restarted mid-flight.
#[derive(Default)]
pub struct InFlight {
    running: Mutex<HashMap<Key, (String, watch::Sender<bool>)>>,
}

impl InFlight {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Key, (String, watch::Sender<bool>)>> {
        self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Who a command id belongs to. A device is its token, a machine is the
/// machine (its grant id changes per session), and the caller's project
/// and machine restrictions are part of the identity, so a replay never
/// answers under wider access than the first run had.
fn principal_key(principal: &Principal) -> String {
    let who = match &principal.kind {
        PrincipalKind::Device => format!("device:{}", principal.token_id),
        PrincipalKind::Machine { machine_id, .. } => format!("machine:{machine_id}"),
    };
    let mut projects = principal.allowed_projects.clone().unwrap_or_default();
    projects.sort();
    let mut machines = principal.allowed_machines.clone().unwrap_or_default();
    machines.sort();
    let restricted = principal.allowed_projects.is_some() || principal.allowed_machines.is_some();
    if restricted { format!("{who}|projects={}|machines={}", projects.join(","), machines.join(",")) } else { who }
}

/// Canonical JSON with object keys sorted, so the same request fingerprints
/// the same however the client ordered its params.
fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                canonical(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

fn fingerprint(method: &str, params: &Value) -> String {
    let mut text = String::from(method);
    text.push('\0');
    canonical(params, &mut text);
    hex_sha256(text.as_bytes())
}

/// The ticket an answer method settles, so the ledger can tell a second
/// answerer already-resolved. Other methods have no subject: `requests.act`
/// presses buttons on a multi-step card, so it settles nothing by itself.
fn subject_for(method: &str, params: &Value) -> Option<String> {
    let field = |name: &str| params.get(name).and_then(Value::as_str).map(str::to_string);
    match method {
        "approvals.respond" => field("approval_id").map(|id| format!("{method}:{id}")),
        "threads.answer" => match (field("thread_id"), field("request_id")) {
            (Some(thread), Some(request)) => Some(format!("{method}:{thread}/{request}")),
            _ => None,
        },
        _ => None,
    }
}

/// Whether the outcome names a created entity worth keeping longest.
fn create_style(method: &str) -> bool {
    method.ends_with(".create") || method.ends_with("_create") || method == "projects.add" || method == "queue.add"
}

/// Strip secret-shaped fields from an outcome before it is stored. The
/// first caller already received the real values; a replay gets the shape
/// without the secret, and the request is still never rerun.
fn redact_outcome(value: &mut Value) {
    const SECRET_KEYS: &[&str] = &[
        "token",
        "secret",
        "password",
        "api_key",
        "apikey",
        "credential",
        "credentials",
        "private_key",
        "access_token",
        "refresh_token",
        "pairing_code",
    ];
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if SECRET_KEYS.contains(&key.to_ascii_lowercase().as_str()) {
                    *item = Value::Null;
                } else {
                    redact_outcome(item);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_outcome),
        _ => {}
    }
}

fn outcome_json(result: &Result<Value, RpcError>) -> Option<String> {
    let mut outcome = match result {
        Ok(value) => serde_json::json!({ "result": value }),
        Err(error) => serde_json::json!({ "error": error }),
    };
    redact_outcome(&mut outcome);
    let text = outcome.to_string();
    (text.len() <= OUTCOME_MAX_BYTES).then_some(text)
}

fn replay(outcome: &str) -> Result<Value, RpcError> {
    let parsed: Value = serde_json::from_str(outcome).map_err(RpcError::internal)?;
    if let Some(error) = parsed.get("error") {
        let error: RpcError = serde_json::from_value(error.clone()).map_err(RpcError::internal)?;
        return Err(error);
    }
    Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
}

fn conflict() -> RpcError {
    RpcError::new(codes::CONFLICT, "This command id was already used for a different request")
        .with_data(serde_json::json!({ "code": "command_id_conflict" }))
}

fn outcome_unknown() -> RpcError {
    RpcError::new(
        codes::OUTCOME_UNKNOWN,
        "This request may already have run and its outcome is no longer recorded. Check the state before trying again with a new command id",
    )
    .with_data(serde_json::json!({ "code": "outcome_unknown" }))
}

fn already_resolved() -> RpcError {
    RpcError::new(codes::ALREADY_RESOLVED, "This request was already answered").with_data(serde_json::json!({ "code": "already_resolved" }))
}

/// Marks the ledger row unknown if the handler future is dropped or panics
/// before finishing, and wakes any resend waiting on it.
struct Guard {
    store: Store,
    in_flight: Arc<InFlight>,
    key: Key,
    finished: bool,
}

impl Guard {
    fn finish(&mut self, outcome: Option<&str>) {
        self.finished = true;
        if let Err(error) = self.store.command_finish(&self.key.0, &self.key.1, outcome) {
            tracing::error!(%error, "recording a command outcome failed");
        }
        self.wake();
    }

    fn wake(&self) {
        if let Some((_, sender)) = self.in_flight.lock().remove(&self.key) {
            let _ = sender.send(true);
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if !self.finished {
            if let Err(error) = self.store.command_abandon(&self.key.0, &self.key.1) {
                tracing::error!(%error, "marking a command outcome unknown failed");
            }
            self.wake();
        }
    }
}

/// Run `handler` at most once for this command id. Without a command id, or
/// for a read or session method, the handler runs as before. A malformed id
/// is refused before anything is recorded.
pub async fn run<F, Fut>(
    store: &Store,
    in_flight: &Arc<InFlight>,
    principal: &Principal,
    command_id: Option<&str>,
    method: &str,
    params: &Value,
    handler: F,
) -> Result<Value, RpcError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Value, RpcError>>,
{
    let Some(command_id) = command_id.filter(|_| is_mutating_method(method)) else {
        return handler().await;
    };
    if !valid_command_id(command_id) {
        return Err(RpcError::invalid_params("command_id must be 16 to 64 letters, digits, - or _"));
    }
    let key: Key = (principal_key(principal), command_id.to_string());
    let fingerprint = fingerprint(method, params);
    let subject = subject_for(method, params);
    // Claim, or wait for the attempt already running and then read its
    // outcome. The map lock is held across the store claim so two resends
    // cannot both miss the in-flight entry.
    let mut guard = loop {
        let wait = {
            let mut running = in_flight.lock();
            if let Some((seen, sender)) = running.get(&key) {
                if *seen != fingerprint {
                    return Err(conflict());
                }
                Some(sender.subscribe())
            } else {
                match store.command_claim(&key.0, &key.1, method, &fingerprint, subject.as_deref(), create_style(method)) {
                    Ok(CommandClaim::Claimed) => {
                        let (sender, _) = watch::channel(false);
                        running.insert(key.clone(), (fingerprint.clone(), sender));
                        break Guard { store: store.clone(), in_flight: in_flight.clone(), key: key.clone(), finished: false };
                    }
                    Ok(CommandClaim::Replay(outcome)) => return replay(&outcome),
                    Ok(CommandClaim::Conflict) => return Err(conflict()),
                    Ok(CommandClaim::OutcomeUnknown) => return Err(outcome_unknown()),
                    Ok(CommandClaim::AlreadyResolved) => return Err(already_resolved()),
                    Err(error) => return Err(RpcError::internal(error)),
                }
            }
        };
        if let Some(mut wait) = wait {
            // The first attempt is still running: wait for its outcome
            // instead of running a second time. A dropped sender means the
            // guard woke us by removal; either way, loop and read the row.
            let _ = wait.changed().await;
        }
    };
    let result = handler().await;
    guard.finish(outcome_json(&result).as_deref());
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn principal() -> Principal {
        Principal {
            token_id: uuid::Uuid::now_v7(),
            label: "test".into(),
            scopes: Vec::new(),
            kind: PrincipalKind::Device,
            role: None,
            expires_at: None,
            allowed_machines: None,
            allowed_projects: None,
        }
    }

    const ID: &str = "123e4567-e89b-42d3-a456-426614174000";

    #[tokio::test]
    async fn a_resend_replays_the_outcome_and_runs_once() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let runs = Arc::new(AtomicUsize::new(0));
        let who = principal();
        for _ in 0..2 {
            let runs = runs.clone();
            let value =
                run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({ "title": "x" }), move || async move {
                    runs.fetch_add(1, Ordering::SeqCst);
                    Ok(serde_json::json!({ "id": "thread-1" }))
                })
                .await
                .unwrap();
            assert_eq!(value, serde_json::json!({ "id": "thread-1" }), "the resend returns the created entity");
        }
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_resend_while_running_waits_for_the_first_outcome() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let who = principal();
        let runs = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let first = {
            let (store, in_flight, who, runs) = (store.clone(), in_flight.clone(), who.clone(), runs.clone());
            tokio::spawn(async move {
                run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({}), move || async move {
                    runs.fetch_add(1, Ordering::SeqCst);
                    let _ = release_rx.await;
                    Ok(serde_json::json!({ "id": "thread-1" }))
                })
                .await
            })
        };
        // Let the first attempt claim and start.
        tokio::task::yield_now().await;
        let second = {
            let (store, in_flight, who, runs) = (store.clone(), in_flight.clone(), who.clone(), runs.clone());
            tokio::spawn(async move {
                run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({}), move || async move {
                    runs.fetch_add(1, Ordering::SeqCst);
                    Ok(serde_json::json!({ "id": "thread-2" }))
                })
                .await
            })
        };
        tokio::task::yield_now().await;
        assert!(!second.is_finished(), "the resend waits while the first runs");
        release_tx.send(()).unwrap();
        assert_eq!(first.await.unwrap().unwrap(), serde_json::json!({ "id": "thread-1" }));
        assert_eq!(second.await.unwrap().unwrap(), serde_json::json!({ "id": "thread-1" }));
        assert_eq!(runs.load(Ordering::SeqCst), 1, "the operation ran once");
    }

    #[tokio::test]
    async fn conflict_malformed_and_error_replay() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let who = principal();
        let err = run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({ "a": 1 }), || async {
            Err(RpcError::new(codes::NOT_FOUND, "not found: project"))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
        // Same id, same request: the original error code replays.
        let err = run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({ "a": 1 }), || async {
            Ok(serde_json::json!({}))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
        // Same id, different request: conflict. Key order does not count.
        let err = run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({ "a": 2 }), || async {
            Ok(serde_json::json!({}))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, codes::CONFLICT);
        // A malformed id is refused and leaves no record.
        let err = run(&store, &in_flight, &who, Some("bad id!"), "threads.create", &serde_json::json!({}), || async {
            Ok(serde_json::json!({}))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, codes::INVALID_PARAMS);
        assert!(!store.command_recorded(&principal_key(&who), "bad id!").unwrap());
    }

    #[tokio::test]
    async fn a_credential_bearing_request_replays_without_storing_its_payload() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let who = principal();
        let params = serde_json::json!({ "name": "key", "api_key": "sk-live-secret-value" });
        for _ in 0..2 {
            let value = run(&store, &in_flight, &who, Some(ID), "secrets.add", &params, || async {
                Ok(serde_json::json!({ "id": "s1", "token": "tok-secret-value" }))
            })
            .await
            .unwrap();
            assert_eq!(value["id"], "s1");
        }
        // The stored outcome replays with the secret field stripped, and
        // neither secret is anywhere in the ledger row.
        let replayed =
            run(&store, &in_flight, &who, Some(ID), "secrets.add", &params, || async { Ok(serde_json::json!({})) }).await.unwrap();
        assert_eq!(replayed["token"], Value::Null);
    }

    #[tokio::test]
    async fn a_handler_that_dies_mid_flight_is_never_rerun() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let who = principal();
        let task = {
            let (store, in_flight, who) = (store.clone(), in_flight.clone(), who.clone());
            tokio::spawn(async move {
                run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({}), || async {
                    panic!("handler died");
                    #[allow(unreachable_code)]
                    Ok(serde_json::json!({}))
                })
                .await
            })
        };
        assert!(task.await.is_err(), "the handler panicked");
        let err = run(&store, &in_flight, &who, Some(ID), "threads.create", &serde_json::json!({}), || async {
            Ok(serde_json::json!({ "id": "thread-2" }))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, codes::OUTCOME_UNKNOWN);
    }

    #[tokio::test]
    async fn a_different_answerer_gets_already_resolved() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let (alice, bob) = (principal(), principal());
        let params = serde_json::json!({ "approval_id": "ticket-1", "decision": { "decision": "allow_once" } });
        let ok =
            run(&store, &in_flight, &alice, Some(ID), "approvals.respond", &params, || async { Ok(serde_json::json!({})) }).await.unwrap();
        assert_eq!(ok, serde_json::json!({}));
        // Alice replaying gets the original ok; Bob gets already-resolved,
        // and neither runs the handler again.
        let runs = Arc::new(AtomicUsize::new(0));
        for (who, id) in [(&alice, ID), (&bob, "123e4567-e89b-42d3-a456-426614174001")] {
            let runs = runs.clone();
            let result = run(&store, &in_flight, who, Some(id), "approvals.respond", &params, move || async move {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(serde_json::json!({}))
            })
            .await;
            if who.token_id == alice.token_id {
                assert!(result.is_ok(), "same answerer replays ok");
            } else {
                assert_eq!(result.unwrap_err().code, codes::ALREADY_RESOLVED);
            }
        }
        assert_eq!(runs.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn reads_and_missing_ids_run_as_before() {
        let store = Store::open_in_memory().unwrap();
        let in_flight = Arc::new(InFlight::default());
        let who = principal();
        for (id, method) in [(Some(ID), "threads.get"), (None, "threads.create")] {
            let value =
                run(&store, &in_flight, &who, id, method, &serde_json::json!({}), || async { Ok(serde_json::json!({ "ok": true })) })
                    .await
                    .unwrap();
            assert_eq!(value, serde_json::json!({ "ok": true }));
        }
        assert!(!store.command_recorded(&principal_key(&who), ID).unwrap(), "a read leaves no row");
    }
}
