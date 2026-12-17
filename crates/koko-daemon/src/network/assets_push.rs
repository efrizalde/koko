//! Attachment bytes for a queued send (`peer.assets.*`).
//!
//! A send queued for a machine that was away names uploads by asset id. The upload lives on the machine the
//! client could reach when the file was attached — often the machine the send queues on, not the target — so
//! before a queued `thread_create`/`thread_send` is delivered, the sending daemon stages each locally held
//! attachment on the target under the same id, in 4 MiB chunks from the offset the target already holds
//! (`peer.assets.chunk`), and settles it with a hash check (`peer.assets.finish`). An attachment this machine
//! does not hold is left alone: the target may already have it (the client uploaded it there while it was
//! online), and if it does not, its refusal names the file to attach again.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::Utc;
use koko_protocol::methods::{AssetInfo, Method, PeerAssetsBegin, PeerAssetsChunk, PeerAssetsFinish};
use koko_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::peers::PeerLink;
use crate::config::Paths;
use crate::orchestrator::remote_delegation::{CallFailure, Delivery, RemoteHub};
use crate::state::AppState;
use koko_store::Store;

/// The same per-attachment cap the HTTP upload route enforces.
const MAX_ASSET_BYTES: u64 = 50 * 1024 * 1024;
/// The most bytes of attachments one queued send may keep on this machine until it is delivered: the upload limit
/// again, so a send of one file at the limit queues as before, while many files just under it no longer pile up.
pub(crate) const MAX_QUEUED_ASSET_BYTES: u64 = MAX_ASSET_BYTES;

fn rpc_invalid(message: impl Into<String>) -> RpcError {
    RpcError::invalid_params(message.into())
}

fn from_value<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, RpcError> {
    serde_json::from_value(if value.is_null() { serde_json::json!({}) } else { value }).map_err(RpcError::invalid_params)
}

fn to_value<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(RpcError::internal)
}

fn staging_dir(paths: &Paths) -> PathBuf {
    paths.assets.join(".staging")
}

fn staged_path(paths: &Paths, asset_id: AssetId) -> PathBuf {
    staging_dir(paths).join(asset_id.to_string())
}

fn sidecar_path(paths: &Paths, asset_id: AssetId) -> PathBuf {
    staging_dir(paths).join(format!("{asset_id}.json"))
}

/// What `begin` announced, kept beside the staged bytes so a restart can still settle the transfer.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Staged {
    name: String,
    media_type: String,
    size: u64,
    sha256: String,
    from: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn landed(paths: &Paths, store: &Store, asset_id: AssetId, size: u64, sha256: &str) -> bool {
    if store.asset_get(asset_id).ok().flatten().is_none() {
        return false;
    }
    match std::fs::read(paths.assets.join(asset_id.to_string())) {
        Ok(bytes) => bytes.len() as u64 == size && sha256_hex(&bytes) == sha256,
        Err(_) => false,
    }
}

/// Answer one `peer.assets.*` request.
pub async fn serve(state: &AppState, link: &Arc<PeerLink>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        PeerAssetsBegin::NAME => to_value(begin(&state.paths, &state.store, &link.machine_id, from_value(params)?)?),
        PeerAssetsChunk::NAME => to_value(chunk(&state.paths, &link.machine_id, from_value(params)?)?),
        PeerAssetsFinish::NAME => to_value(finish(&state.paths, &state.store, &link.machine_id, from_value(params)?)?),
        _ => Err(RpcError::method_not_found(method)),
    }
}

fn begin(paths: &Paths, store: &Store, from: &str, params: PeerAssetsBeginParams) -> Result<PeerAssetsBeginResult, RpcError> {
    if params.size > MAX_ASSET_BYTES {
        return Err(rpc_invalid("attachments are limited to 50 MB"));
    }
    if params.sha256.len() != 64 || !params.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(rpc_invalid("the asset hash is not a SHA-256"));
    }
    let sha256 = params.sha256.to_ascii_lowercase();
    if landed(paths, store, params.asset_id, params.size, &sha256) {
        return Ok(PeerAssetsBeginResult { offset: params.size, complete: true });
    }
    if store.asset_get(params.asset_id).map_err(RpcError::internal)?.is_some() {
        return Err(rpc_invalid("that asset id already holds different bytes on this machine"));
    }
    std::fs::create_dir_all(staging_dir(paths)).map_err(RpcError::internal)?;
    let sidecar = sidecar_path(paths, params.asset_id);
    let staged =
        Staged { name: params.name.clone(), media_type: params.media_type.clone(), size: params.size, sha256, from: from.to_string() };
    let held = match std::fs::read(&sidecar).ok().and_then(|bytes| serde_json::from_slice::<Staged>(&bytes).ok()) {
        // A repeat of the same announcement resumes; a different one restarts the staging.
        Some(previous) if previous.size == staged.size && previous.sha256 == staged.sha256 && previous.from == staged.from => {
            std::fs::metadata(staged_path(paths, params.asset_id)).map(|meta| meta.len()).unwrap_or(0)
        }
        _ => {
            std::fs::write(&sidecar, serde_json::to_vec(&staged).map_err(RpcError::internal)?).map_err(RpcError::internal)?;
            let _ = std::fs::remove_file(staged_path(paths, params.asset_id));
            0
        }
    };
    Ok(PeerAssetsBeginResult { offset: held.min(params.size), complete: false })
}

fn staged_of(paths: &Paths, from: &str, asset_id: AssetId) -> Result<Staged, RpcError> {
    let staged: Staged = std::fs::read(sidecar_path(paths, asset_id))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or_else(|| rpc_invalid("that asset was not announced; begin it first"))?;
    if staged.from != from {
        return Err(rpc_invalid("that asset is being sent by another machine"));
    }
    Ok(staged)
}

fn chunk(paths: &Paths, from: &str, params: PeerAssetsChunkParams) -> Result<PeerAssetsChunkResult, RpcError> {
    let staged = staged_of(paths, from, params.asset_id)?;
    let bytes = B64.decode(&params.data).map_err(|_| rpc_invalid("the chunk is not base64"))?;
    if bytes.len() > PUSH_CHUNK_BYTES {
        return Err(rpc_invalid("A chunk is at most 4 MiB."));
    }
    let path = staged_path(paths, params.asset_id);
    let held = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    if params.offset != held {
        return Ok(PeerAssetsChunkResult { offset: held });
    }
    if held + bytes.len() as u64 > staged.size {
        return Err(rpc_invalid("That chunk is longer than the file."));
    }
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(RpcError::internal)?;
    file.write_all(&bytes).map_err(RpcError::internal)?;
    Ok(PeerAssetsChunkResult { offset: held + bytes.len() as u64 })
}

fn finish(paths: &Paths, store: &Store, from: &str, params: PeerAssetsFinishParams) -> Result<PeerAssetsFinishResult, RpcError> {
    let staged = staged_of(paths, from, params.asset_id)?;
    let bytes = std::fs::read(staged_path(paths, params.asset_id)).map_err(RpcError::internal)?;
    if bytes.len() as u64 != staged.size || sha256_hex(&bytes) != staged.sha256 {
        let _ = std::fs::remove_file(staged_path(paths, params.asset_id));
        let _ = std::fs::remove_file(sidecar_path(paths, params.asset_id));
        return Err(rpc_invalid("the staged bytes do not match the announced file; send it again"));
    }
    std::fs::create_dir_all(&paths.assets).map_err(RpcError::internal)?;
    std::fs::rename(staged_path(paths, params.asset_id), paths.assets.join(params.asset_id.to_string())).map_err(RpcError::internal)?;
    let _ = std::fs::remove_file(sidecar_path(paths, params.asset_id));
    if store.asset_get(params.asset_id).map_err(RpcError::internal)?.is_none() {
        store
            .asset_insert(&AssetInfo {
                id: params.asset_id,
                name: staged.name,
                media_type: staged.media_type,
                size: staged.size,
                created_at: Utc::now(),
            })
            .map_err(RpcError::internal)?;
    }
    Ok(PeerAssetsFinishResult { asset_id: params.asset_id, size: staged.size })
}

// ---- the sending side ----

/// Whether this machine holds `asset_id`: its record and its bytes. Only held attachments are pushed (and counted).
fn holds(paths: &Paths, store: &Store, asset_id: AssetId) -> bool {
    store.asset_get(asset_id).ok().flatten().is_some() && paths.assets.join(asset_id.to_string()).is_file()
}

/// The bytes of `message`'s attachments that this machine holds and would keep until delivery, each counted once.
/// A record or file that cannot be read is an error, never a zero: the cap must not let a send through unmeasured.
fn held_bytes(paths: &Paths, store: &Store, message: &UserMessage) -> Result<u64, RpcError> {
    let mut seen = std::collections::HashSet::new();
    let mut total = 0u64;
    for part in &message.parts {
        let ContentPart::Attachment { asset_id, .. } = part else { continue };
        if !seen.insert(*asset_id) || store.asset_get(*asset_id).map_err(RpcError::internal)?.is_none() {
            continue;
        }
        match std::fs::metadata(paths.assets.join(asset_id.to_string())) {
            Ok(meta) if meta.is_file() => total = total.saturating_add(meta.len()),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(RpcError::internal(format!("could not measure an attachment: {error}"))),
        }
    }
    Ok(total)
}

/// Refuse to queue a send whose attachments held here exceed `MAX_QUEUED_ASSET_BYTES` (#409), at compose time,
/// rather than keeping them on disk for days. Attachments uploaded straight to the target are not held here and do
/// not count.
pub fn check_queued_attachments(paths: &Paths, store: &Store, message: &UserMessage) -> Result<(), RpcError> {
    let held = held_bytes(paths, store, message)?;
    if held <= MAX_QUEUED_ASSET_BYTES {
        return Ok(());
    }
    let limit = MAX_QUEUED_ASSET_BYTES / (1024 * 1024);
    let detail = format!(
        "The attachments of this message total {} MB; a message queued for an away machine can carry up to {limit} MB.",
        held.div_ceil(1024 * 1024)
    );
    let problem = Problem::new(ProblemKind::InvalidInput, detail.clone()).with_subject("attachments").with_copy(
        "Too many attachments to queue",
        format!("Remove some attachments to stay within {limit} MB, or send this once the machine is back."),
    );
    Err(RpcError::invalid_params(detail).with_problem(&problem))
}

/// One attachment of a queued send that this machine holds but could not stage on the target, because
/// the target does not take staging. The caller delivers the message without it and names it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unstaged {
    pub asset_id: AssetId,
    pub name: String,
}

/// Stage every attachment of `message` that this machine holds on `target`, before the send that names them is
/// delivered. Attachments held elsewhere are skipped (see the module note). The attachments that could not
/// travel because the target does not take staging come back as [`Unstaged`]; transient failures are a
/// [`Delivery::Retry`], as before.
pub async fn push_message_assets(
    paths: &Paths,
    store: &Store,
    hub: &dyn RemoteHub,
    target: &str,
    message: &UserMessage,
) -> Result<Vec<Unstaged>, Delivery> {
    let mut held: Vec<Unstaged> = Vec::new();
    for part in &message.parts {
        let ContentPart::Attachment { asset_id, name, .. } = part else { continue };
        if holds(paths, store, *asset_id) && !held.iter().any(|seen| seen.asset_id == *asset_id) {
            held.push(Unstaged { asset_id: *asset_id, name: name.clone() });
        }
    }
    if held.is_empty() {
        return Ok(Vec::new());
    }
    // Presence decides before any staging call: a target that does not advertise staging gets the
    // degraded delivery, and one whose presence has not arrived yet is waited for, never guessed at.
    let target_info = hub.target(target);
    match target_info.as_ref().and_then(|target| target.features.as_ref()) {
        Some(listed) if !listed.iter().any(|feature| feature == features::ASSETS_PUSH_V1) => return Ok(held),
        Some(_) => {}
        None => {
            let name = target_info.map_or_else(|| "That machine".to_string(), |target| target.name);
            return Err(Delivery::Retry(format!("Waiting to hear which version {name} runs before sending its attachments")));
        }
    }
    for (index, unstaged) in held.iter().enumerate() {
        let Some(ContentPart::Attachment { name, media_type, size, .. }) =
            message.parts.iter().find(|part| matches!(part, ContentPart::Attachment { asset_id, .. } if *asset_id == unstaged.asset_id))
        else {
            continue;
        };
        match push_one(paths, hub, target, unstaged.asset_id, name, media_type, *size).await {
            Ok(()) => {}
            // Presence said staging, the answer says otherwise (a downgrade, a stale presence): degrade
            // with everything not yet staged, exactly as if presence had never listed it.
            Err(PushError::Unsupported) => return Ok(held[index..].to_vec()),
            Err(PushError::Delivery(delivery)) => return Err(delivery),
        }
    }
    Ok(Vec::new())
}

/// `message` as it travels to a target that cannot take staging: the un-staged attachments are left out
/// (the target would refuse the whole send for an upload it does not have) and named in a note, so the
/// thread itself says what to attach again. The queued payload is not changed; only this delivery is.
pub fn without_unstaged(message: &UserMessage, unstaged: &[Unstaged]) -> UserMessage {
    let mut parts: Vec<ContentPart> = message
        .parts
        .iter()
        .filter(|part| !matches!(part, ContentPart::Attachment { asset_id, .. } if unstaged.iter().any(|seen| seen.asset_id == *asset_id)))
        .cloned()
        .collect();
    parts.push(ContentPart::Text { text: unstaged_note(unstaged) });
    UserMessage { parts }
}

/// The words that name the attachments that did not travel, in the delivered message and on the outbox item.
pub fn unstaged_note(unstaged: &[Unstaged]) -> String {
    let names: Vec<&str> = unstaged.iter().map(|seen| seen.name.as_str()).collect();
    let (what, verb) = if names.len() == 1 {
        (format!("The attachment {} ", names[0]), "was")
    } else {
        (format!("The attachments {} ", names.join(", ")), "were")
    };
    format!(
        "[{what}{verb} not sent with this message: that machine runs an older Koko that cannot receive queued attachments. Attach {} again once it is updated.]",
        if names.len() == 1 { "it" } else { "them" }
    )
}

/// Why staging one attachment stopped: the target does not take staging at all, or a delivery outcome.
enum PushError {
    Unsupported,
    Delivery(Delivery),
}

impl From<Delivery> for PushError {
    fn from(delivery: Delivery) -> Self {
        PushError::Delivery(delivery)
    }
}

async fn push_one(
    paths: &Paths,
    hub: &dyn RemoteHub,
    target: &str,
    asset_id: AssetId,
    name: &str,
    media_type: &str,
    size: u64,
) -> Result<(), PushError> {
    let path = paths.assets.join(asset_id.to_string());
    let bytes = std::fs::read(&path)
        .map_err(|error| Delivery::Failed(format!("{name} could not be read on this machine, so it cannot be sent: {error}")))?;
    if bytes.len() as u64 != size {
        return Err(Delivery::Failed(format!("{name} changed on this machine, so it cannot be sent. Attach it again.")).into());
    }
    let sha256 = sha256_hex(&bytes);
    let begin = PeerAssetsBeginParams { asset_id, name: name.to_string(), media_type: media_type.to_string(), size, sha256 };
    let answer = call(hub, target, PeerAssetsBegin::NAME, serde_json::to_value(begin).unwrap_or(Value::Null), name).await?;
    let begin: PeerAssetsBeginResult =
        serde_json::from_value(answer).map_err(|_| Delivery::Failed(format!("the machine answered unreadably about {name}")))?;
    if begin.complete {
        return Ok(());
    }
    let mut offset = begin.offset;
    let mut file =
        std::fs::File::open(&path).map_err(|error| Delivery::Failed(format!("{name} could not be read on this machine: {error}")))?;
    while offset < size {
        let want = ((size - offset) as usize).min(PUSH_CHUNK_BYTES);
        let mut chunk = vec![0u8; want];
        file.seek(SeekFrom::Start(offset))
            .and_then(|_| file.read_exact(&mut chunk))
            .map_err(|error| Delivery::Failed(format!("{name} could not be read on this machine: {error}")))?;
        let request = PeerAssetsChunkParams { asset_id, offset, data: B64.encode(&chunk) };
        let answer = call(hub, target, PeerAssetsChunk::NAME, serde_json::to_value(request).unwrap_or(Value::Null), name).await?;
        let result: PeerAssetsChunkResult =
            serde_json::from_value(answer).map_err(|_| Delivery::Failed(format!("the machine answered unreadably about {name}")))?;
        if result.offset == offset {
            return Err(Delivery::Retry(format!("{name} did not advance on the other machine")).into());
        }
        offset = result.offset;
    }
    let request = PeerAssetsFinishParams { asset_id };
    call(hub, target, PeerAssetsFinish::NAME, serde_json::to_value(request).unwrap_or(Value::Null), name).await?;
    Ok(())
}

async fn call(hub: &dyn RemoteHub, target: &str, method: &str, params: Value, name: &str) -> Result<Value, PushError> {
    match hub.call(target, method, params).await {
        Ok(value) => Ok(value),
        Err(CallFailure::Offline(reason)) => Err(Delivery::Retry(reason).into()),
        Err(CallFailure::Gone(reason)) => Err(Delivery::Failed(reason).into()),
        // An older Koko does not know `peer.assets.*` at all: that is the missing capability, not a failure.
        Err(CallFailure::Remote(error)) if error.code == codes::METHOD_NOT_FOUND => Err(PushError::Unsupported),
        Err(CallFailure::Remote(error)) => Err(match error.code {
            codes::INTERNAL_ERROR | codes::THREAD_BUSY | codes::NOT_AVAILABLE => Delivery::Retry(error.message),
            _ => Delivery::Failed(format!("{name} could not be sent: {}", error.message)),
        }
        .into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn fixture(label: &str) -> (Paths, Store) {
        let root = std::env::temp_dir().join(format!("koko-assets-{label}-{}", Uuid::now_v7()));
        let paths = Paths::resolve(Some(root)).unwrap();
        std::fs::create_dir_all(&paths.assets).unwrap();
        (paths, Store::open_in_memory().unwrap())
    }

    fn announce(asset_id: AssetId, bytes: &[u8]) -> PeerAssetsBeginParams {
        PeerAssetsBeginParams {
            asset_id,
            name: "shot.png".into(),
            media_type: "image/png".into(),
            size: bytes.len() as u64,
            sha256: sha256_hex(bytes),
        }
    }

    #[test]
    fn an_asset_stages_in_chunks_and_lands_under_its_id() {
        let (paths, store) = fixture("land");
        let id = Uuid::now_v7();
        let bytes: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        let begun = begin(&paths, &store, "machine-a", announce(id, &bytes)).unwrap();
        assert_eq!((begun.offset, begun.complete), (0, false));
        let first = chunk(&paths, "machine-a", PeerAssetsChunkParams { asset_id: id, offset: 0, data: B64.encode(&bytes[..400]) }).unwrap();
        assert_eq!(first.offset, 400);
        // A chunk at the wrong offset reports where to resume instead of corrupting the staging.
        let resumed =
            chunk(&paths, "machine-a", PeerAssetsChunkParams { asset_id: id, offset: 0, data: B64.encode(&bytes[..10]) }).unwrap();
        assert_eq!(resumed.offset, 400);
        // A repeat announcement resumes from the staged offset.
        let again = begin(&paths, &store, "machine-a", announce(id, &bytes)).unwrap();
        assert_eq!(again.offset, 400);
        chunk(&paths, "machine-a", PeerAssetsChunkParams { asset_id: id, offset: 400, data: B64.encode(&bytes[400..]) }).unwrap();
        let done = finish(&paths, &store, "machine-a", PeerAssetsFinishParams { asset_id: id }).unwrap();
        assert_eq!(done.size, 1000);
        assert_eq!(std::fs::read(paths.assets.join(id.to_string())).unwrap(), bytes);
        let info = store.asset_get(id).unwrap().unwrap();
        assert_eq!((info.name.as_str(), info.size), ("shot.png", 1000));
        // Landed: a repeat delivery is already complete.
        let repeat = begin(&paths, &store, "machine-a", announce(id, &bytes)).unwrap();
        assert!(repeat.complete);
    }

    #[test]
    fn a_hash_mismatch_discards_the_staging_and_another_machine_cannot_feed_it() {
        let (paths, store) = fixture("guard");
        let id = Uuid::now_v7();
        let bytes = b"hello attachment".to_vec();
        begin(&paths, &store, "machine-a", announce(id, &bytes)).unwrap();
        assert!(chunk(&paths, "machine-b", PeerAssetsChunkParams { asset_id: id, offset: 0, data: B64.encode(&bytes) }).is_err());
        chunk(&paths, "machine-a", PeerAssetsChunkParams { asset_id: id, offset: 0, data: B64.encode(b"hello attachmenX") }).unwrap();
        assert!(finish(&paths, &store, "machine-a", PeerAssetsFinishParams { asset_id: id }).is_err());
        assert!(store.asset_get(id).unwrap().is_none());
        assert!(!staged_path(&paths, id).exists());
    }

    #[test]
    fn oversize_and_bad_hash_announcements_are_refused() {
        let (paths, store) = fixture("refuse");
        let id = Uuid::now_v7();
        let mut big = announce(id, b"x");
        big.size = MAX_ASSET_BYTES + 1;
        assert!(begin(&paths, &store, "machine-a", big).is_err());
        let mut bad = announce(id, b"x");
        bad.sha256 = "not-a-hash".into();
        assert!(begin(&paths, &store, "machine-a", bad).is_err());
    }

    /// A hub whose `peer.assets.*` calls land on the target fixture's staging, the way the session would carry them.
    /// `features` is what the target's presence lists (`None`: no presence heard yet); `refuse` answers every
    /// staging call with that error code instead, the way an older or busy machine would.
    struct LoopHub {
        paths: Paths,
        store: Store,
        features: Option<Vec<String>>,
        refuse: Option<i32>,
        calls: std::sync::atomic::AtomicUsize,
    }

    impl LoopHub {
        fn capable(paths: Paths, store: Store) -> Self {
            Self { paths, store, features: Some(vec![features::ASSETS_PUSH_V1.to_string()]), refuse: None, calls: Default::default() }
        }
    }

    #[async_trait::async_trait]
    impl RemoteHub for LoopHub {
        fn self_id(&self) -> String {
            "machine-a".into()
        }
        fn self_name(&self) -> String {
            "a".into()
        }
        fn resolve(&self, _query: &str) -> Result<crate::orchestrator::remote_delegation::RemoteTarget, String> {
            Err("unused".into())
        }
        fn target(&self, id: &str) -> Option<crate::orchestrator::remote_delegation::RemoteTarget> {
            Some(crate::orchestrator::remote_delegation::RemoteTarget {
                id: id.to_string(),
                name: "b".into(),
                online: true,
                paused: false,
                features: self.features.clone(),
                time_zone: None,
            })
        }
        fn targets(&self) -> Vec<crate::orchestrator::remote_delegation::RemoteTarget> {
            Vec::new()
        }
        async fn call(&self, _target: &str, method: &str, params: Value) -> Result<Value, CallFailure> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(code) = self.refuse {
                return Err(CallFailure::Remote(RpcError::new(code, "refused")));
            }
            let answer = match method {
                PeerAssetsBegin::NAME => begin(&self.paths, &self.store, "machine-a", serde_json::from_value(params).unwrap())
                    .map(|r| serde_json::to_value(r).unwrap()),
                PeerAssetsChunk::NAME => {
                    chunk(&self.paths, "machine-a", serde_json::from_value(params).unwrap()).map(|r| serde_json::to_value(r).unwrap())
                }
                PeerAssetsFinish::NAME => finish(&self.paths, &self.store, "machine-a", serde_json::from_value(params).unwrap())
                    .map(|r| serde_json::to_value(r).unwrap()),
                _ => return Err(CallFailure::Gone("unused".into())),
            };
            answer.map_err(CallFailure::Remote)
        }
        fn changes(&self) -> tokio::sync::broadcast::Receiver<()> {
            tokio::sync::broadcast::channel(1).1
        }
        fn kick(&self) {}
        async fn kicked(&self) {
            std::future::pending().await
        }
        fn shutdown(&self) -> tokio_util::sync::CancellationToken {
            tokio_util::sync::CancellationToken::new()
        }
    }

    #[tokio::test]
    async fn a_queued_sends_attachment_travels_to_the_target_before_delivery() {
        let (home_paths, home_store) = fixture("home");
        let (target_paths, target_store) = fixture("target");
        let id = Uuid::now_v7();
        let bytes: Vec<u8> = (0..5000u32).map(|i| (i % 253) as u8).collect();
        std::fs::write(home_paths.assets.join(id.to_string()), &bytes).unwrap();
        home_store
            .asset_insert(&AssetInfo {
                id,
                name: "notes.txt".into(),
                media_type: "text/plain".into(),
                size: bytes.len() as u64,
                created_at: Utc::now(),
            })
            .unwrap();
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "see attached".into() },
                ContentPart::Attachment {
                    asset_id: id,
                    name: "notes.txt".into(),
                    media_type: "text/plain".into(),
                    size: bytes.len() as u64,
                    duration_ms: None,
                },
                // Held nowhere: skipped, so a target that already has it can still take the send.
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "elsewhere.png".into(),
                    media_type: "image/png".into(),
                    size: 3,
                    duration_ms: None,
                },
            ],
        };
        let hub = LoopHub::capable(target_paths.clone(), target_store);
        assert!(push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await.unwrap().is_empty());
        assert_eq!(std::fs::read(target_paths.assets.join(id.to_string())).unwrap(), bytes);
        assert!(hub.store.asset_get(id).unwrap().is_some());
        // Delivering again is a no-op: the target already holds the asset.
        assert!(push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await.unwrap().is_empty());
    }

    /// A message holding one attachment here, plus one held nowhere.
    fn held_message(paths: &Paths, store: &Store) -> (Uuid, UserMessage) {
        let id = Uuid::now_v7();
        std::fs::write(paths.assets.join(id.to_string()), b"png bytes").unwrap();
        store
            .asset_insert(&AssetInfo { id, name: "shot.png".into(), media_type: "image/png".into(), size: 9, created_at: Utc::now() })
            .unwrap();
        let message = UserMessage {
            parts: vec![
                ContentPart::Text { text: "look".into() },
                ContentPart::Attachment {
                    asset_id: id,
                    name: "shot.png".into(),
                    media_type: "image/png".into(),
                    size: 9,
                    duration_ms: None,
                },
                ContentPart::Attachment {
                    asset_id: Uuid::now_v7(),
                    name: "elsewhere.png".into(),
                    media_type: "image/png".into(),
                    size: 3,
                    duration_ms: None,
                },
            ],
        };
        (id, message)
    }

    #[tokio::test]
    async fn a_target_without_the_capability_is_never_asked_to_stage() {
        let (home_paths, home_store) = fixture("old-home");
        let (target_paths, target_store) = fixture("old-target");
        let (id, message) = held_message(&home_paths, &home_store);
        // An older presence, and a very old one that lists no features at all, degrade the same way.
        for listed in [vec![features::NETWORK_V1.to_string()], Vec::new()] {
            let mut hub = LoopHub::capable(target_paths.clone(), target_store.clone());
            hub.features = Some(listed);
            let unstaged = push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await.unwrap();
            assert_eq!(unstaged, vec![Unstaged { asset_id: id, name: "shot.png".into() }], "only the held attachment is named");
            assert_eq!(hub.calls.load(std::sync::atomic::Ordering::SeqCst), 0, "no staging call is made");
            assert!(hub.store.asset_get(id).unwrap().is_none());
        }
        // The message that travels keeps its text and the attachment held elsewhere, drops the held one,
        // and names it.
        let unstaged = vec![Unstaged { asset_id: id, name: "shot.png".into() }];
        let degraded = without_unstaged(&message, &unstaged);
        let texts: Vec<&str> = degraded
            .parts
            .iter()
            .filter_map(|part| match part {
                ContentPart::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(texts[0], "look");
        assert!(texts[1].contains("shot.png") && texts[1].contains("older Koko") && texts[1].contains("Attach it again"), "{}", texts[1]);
        assert!(
            degraded.parts.iter().any(|part| matches!(part, ContentPart::Attachment { name, .. } if name == "elsewhere.png")),
            "an attachment the target may already hold stays"
        );
        assert!(!degraded.parts.iter().any(|part| matches!(part, ContentPart::Attachment { asset_id, .. } if *asset_id == id)));
    }

    #[tokio::test]
    async fn no_presence_yet_waits_and_an_unknown_method_degrades() {
        let (home_paths, home_store) = fixture("wait-home");
        let (target_paths, target_store) = fixture("wait-target");
        let (id, message) = held_message(&home_paths, &home_store);

        // No presence heard yet: wait for it rather than guessing the target cannot stage.
        let mut hub = LoopHub::capable(target_paths.clone(), target_store.clone());
        hub.features = None;
        match push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await {
            Err(Delivery::Retry(reason)) => assert!(reason.contains("Waiting to hear"), "{reason}"),
            other => panic!("expected a retry, got {other:?}"),
        }
        assert_eq!(hub.calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        // Presence listed staging but the call is unknown there: degrade, do not fail.
        let mut hub = LoopHub::capable(target_paths.clone(), target_store.clone());
        hub.refuse = Some(codes::METHOD_NOT_FOUND);
        let unstaged = push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await.unwrap();
        assert_eq!(unstaged, vec![Unstaged { asset_id: id, name: "shot.png".into() }]);

        // A transient refusal still retries; only the missing capability degrades.
        for code in [codes::NOT_AVAILABLE, codes::THREAD_BUSY, codes::INTERNAL_ERROR] {
            let mut hub = LoopHub::capable(target_paths.clone(), target_store.clone());
            hub.refuse = Some(code);
            match push_message_assets(&home_paths, &home_store, &hub, "machine-b", &message).await {
                Err(Delivery::Retry(_)) => {}
                other => panic!("code {code}: expected a retry, got {other:?}"),
            }
        }
    }

    /// An attachment this machine holds, `size` bytes long (a sparse file, so the tests write no real data).
    fn hold(paths: &Paths, store: &Store, size: u64) -> ContentPart {
        let id = Uuid::now_v7();
        std::fs::File::create(paths.assets.join(id.to_string())).unwrap().set_len(size).unwrap();
        store
            .asset_insert(&AssetInfo {
                id,
                name: "big.bin".into(),
                media_type: "application/octet-stream".into(),
                size,
                created_at: Utc::now(),
            })
            .unwrap();
        ContentPart::Attachment {
            asset_id: id,
            name: "big.bin".into(),
            media_type: "application/octet-stream".into(),
            size,
            duration_ms: None,
        }
    }

    #[test]
    fn a_queued_send_may_hold_up_to_the_upload_limit_here_and_no_more() {
        let (paths, store) = fixture("queued-cap");
        let mb = 1024 * 1024;
        // One file at the limit queues as before.
        let at_limit = UserMessage { parts: vec![hold(&paths, &store, MAX_QUEUED_ASSET_BYTES)] };
        check_queued_attachments(&paths, &store, &at_limit).unwrap();
        // Many files each under the limit, together over it, are refused with a problem that names the limit.
        let over = UserMessage { parts: (0..3).map(|_| hold(&paths, &store, 20 * mb)).collect() };
        let error = check_queued_attachments(&paths, &store, &over).unwrap_err();
        assert_eq!(error.code, codes::INVALID_PARAMS);
        let problem = error.problem().unwrap();
        assert_eq!(problem.kind, ProblemKind::InvalidInput);
        assert!(problem.detail.unwrap().contains("50 MB"), "{error:?}");
        // The same attachment named twice is held once, and counted once.
        let twice = hold(&paths, &store, 30 * mb);
        check_queued_attachments(&paths, &store, &UserMessage { parts: vec![twice.clone(), twice] }).unwrap();
    }

    #[test]
    fn attachments_not_held_here_do_not_count() {
        let (paths, store) = fixture("queued-elsewhere");
        let mb = 1024 * 1024;
        let held = hold(&paths, &store, 40 * mb);
        // Uploaded straight to the target: no record and no bytes here.
        let elsewhere = ContentPart::Attachment {
            asset_id: Uuid::now_v7(),
            name: "there.bin".into(),
            media_type: "application/octet-stream".into(),
            size: 40 * mb,
            duration_ms: None,
        };
        // A record whose bytes are gone is not pushed, so it is not held either.
        let ContentPart::Attachment { asset_id: gone, .. } = hold(&paths, &store, 40 * mb) else { unreachable!() };
        std::fs::remove_file(paths.assets.join(gone.to_string())).unwrap();
        let gone = ContentPart::Attachment {
            asset_id: gone,
            name: "gone.bin".into(),
            media_type: "application/octet-stream".into(),
            size: 40 * mb,
            duration_ms: None,
        };
        check_queued_attachments(
            &paths,
            &store,
            &UserMessage { parts: vec![held, elsewhere, gone, ContentPart::Text { text: "hi".into() }] },
        )
        .unwrap();
    }
}
