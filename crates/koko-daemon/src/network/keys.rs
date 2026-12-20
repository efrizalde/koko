//! Machine keys (design §2.1).
//!
//! Each machine holds two long-lived key pairs: an Ed25519 signing key (membership operations,
//! handshake challenges, well-known proofs) and an X25519 sealing key (secrets and borrowed tokens
//! are sealed to it). On Windows the private halves are DPAPI-wrapped in
//! `<data dir>/network/machine.key`. On macOS and Linux the default is Keychain/Secret Service:
//! the file contains only an OS-store marker, while `KOKO_HEADLESS=1` or
//! `KOKO_KEY_STORAGE=plaintext` selects a 0600 file fallback in a 0700 directory.
//!
//! A locked or missing OS-store entry is an error, even in headless mode. Migration changes only
//! the wrapping; the same keys are needed for machine identity and saved secrets.

use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rand::RngExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as SealingPublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

/// The directory under the data directory that holds the network's private state.
pub const NETWORK_DIR: &str = "network";
/// The private key file inside [`NETWORK_DIR`].
pub const KEY_FILE: &str = "machine.key";

const KEY_FILE_VERSION: u32 = 1;

/// Why a signature or a public key was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeyError {
    #[error("not a valid Ed25519 public key")]
    BadPublicKey,
    #[error("not a valid Ed25519 signature")]
    BadSignature,
    #[error("the signature does not match")]
    Mismatch,
}

/// A machine's two key pairs. The private halves never leave this struct except through
/// [`MachineKeys::sealing_secret`], which the sealed-box code of M5 uses.
pub struct MachineKeys {
    signing: SigningKey,
    sealing: StaticSecret,
}

impl std::fmt::Debug for MachineKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineKeys").field("fingerprint", &self.fingerprint()).finish_non_exhaustive()
    }
}

impl MachineKeys {
    /// Two fresh key pairs from the operating system's random source.
    pub fn generate() -> Self {
        let mut signing = [0u8; 32];
        let mut sealing = [0u8; 32];
        rand::rng().fill(&mut signing);
        rand::rng().fill(&mut sealing);
        Self::from_seeds(signing, sealing)
    }

    fn from_seeds(mut signing: [u8; 32], mut sealing: [u8; 32]) -> Self {
        let out = Self { signing: SigningKey::from_bytes(&signing), sealing: StaticSecret::from(sealing) };
        signing.zeroize();
        sealing.zeroize();
        out
    }

    pub fn signing_public(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    /// The signing public key as standard base64, the form `MachineDescriptor.signing_key` uses.
    pub fn signing_public_b64(&self) -> String {
        B64.encode(self.signing_public())
    }

    pub fn sealing_public(&self) -> [u8; 32] {
        SealingPublicKey::from(&self.sealing).to_bytes()
    }

    /// The sealing public key as standard base64, the form `MachineDescriptor.sealing_key` uses.
    pub fn sealing_public_b64(&self) -> String {
        B64.encode(self.sealing_public())
    }

    /// The first 16 hex characters of the SHA-256 of the signing public key.
    pub fn fingerprint(&self) -> String {
        fingerprint_of(&self.signing_public())
    }

    /// An Ed25519 signature over `message`, 64 bytes.
    pub fn sign(&self, message: &[u8]) -> Vec<u8> {
        self.signing.sign(message).to_bytes().to_vec()
    }

    /// The X25519 secret, for opening what was sealed to this machine.
    pub fn sealing_secret(&self) -> &StaticSecret {
        &self.sealing
    }
}

/// The first 16 hex characters of the SHA-256 of a signing public key.
pub fn fingerprint_of(signing_public: &[u8]) -> String {
    let digest = Sha256::digest(signing_public);
    digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

/// Verify an Ed25519 signature against a public key given as standard base64. Verification is
/// strict: it refuses small-order keys and non-canonical signatures.
pub fn verify_signature(signing_public_b64: &str, message: &[u8], signature: &[u8]) -> Result<(), KeyError> {
    let bytes: [u8; 32] = B64.decode(signing_public_b64).ok().and_then(|raw| raw.try_into().ok()).ok_or(KeyError::BadPublicKey)?;
    let key = VerifyingKey::from_bytes(&bytes).map_err(|_| KeyError::BadPublicKey)?;
    let signature = Signature::from_slice(signature).map_err(|_| KeyError::BadSignature)?;
    key.verify_strict(message, &signature).map_err(|_| KeyError::Mismatch)
}

// ---- protecting the file at rest ----

/// How the key file's contents are protected at rest.
pub trait Protector: Send + Sync {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>>;
    fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>>;
    /// Unwrap a protected payload while reporting whether a legacy (less restrictive) wrapping was
    /// accepted so callers can atomically re-wrap and persist under current policy.
    fn unprotect_compat(&self, protected: &[u8]) -> Result<(Vec<u8>, bool)> {
        Ok((self.unprotect(protected)?, false))
    }
}

/// Contents in the clear; the file mode (0600 in a 0700 directory) is the protection.
pub struct Plain;

impl Protector for Plain {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>> {
        Ok(plain.to_vec())
    }

    fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>> {
        Ok(protected.to_vec())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
const OS_STORE_SERVICE: &str = "dev.koko.machine-protected";

#[cfg(any(target_os = "macos", target_os = "linux"))]
const OS_STORE_MARKER: &[u8] = b"koko-os-key-v1:";

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct UnixProtector;

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl UnixProtector {
    fn use_os_store(storage: Option<&std::ffi::OsStr>, headless: Option<&std::ffi::OsStr>) -> Result<bool> {
        match storage.map(std::ffi::OsStr::to_str) {
            Some(Some("plaintext" | "file")) => Ok(false),
            Some(Some("keyring" | "os")) => Ok(true),
            Some(Some("auto")) | None => Ok(headless != Some("1".as_ref())),
            _ => bail!("KOKO_KEY_STORAGE must be auto, keyring, or plaintext"),
        }
    }

    fn configured_os_store() -> Result<bool> {
        Self::use_os_store(std::env::var_os("KOKO_KEY_STORAGE").as_deref(), std::env::var_os("KOKO_HEADLESS").as_deref())
    }

    fn digest(plain: &[u8]) -> String {
        Sha256::digest(plain).iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn marker(plain: &[u8]) -> Vec<u8> {
        format!("{}{}", String::from_utf8_lossy(OS_STORE_MARKER), Self::digest(plain)).into_bytes()
    }

    fn account(marker: &[u8]) -> Result<String> {
        let digest = marker
            .strip_prefix(OS_STORE_MARKER)
            .filter(|digest| digest.len() == 64 && digest.iter().all(u8::is_ascii_hexdigit))
            .context("the OS-protected key marker is invalid")?;
        Ok(format!("koko-{}", String::from_utf8_lossy(digest)))
    }

    #[cfg(target_os = "macos")]
    fn save_secret(account: &str, plain: &[u8]) -> Result<()> {
        Ok(keyring::Entry::new(OS_STORE_SERVICE, account)?.set_secret(plain)?)
    }

    #[cfg(target_os = "macos")]
    fn read_secret(account: &str) -> Result<Option<Vec<u8>>> {
        match keyring::Entry::new(OS_STORE_SERVICE, account)?.get_secret() {
            Ok(plain) => Ok(Some(plain)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    fn delete_secret(account: &str) -> Result<()> {
        match keyring::Entry::new(OS_STORE_SERVICE, account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    #[cfg(target_os = "linux")]
    fn secret_service() -> Result<dbus_secret_service::SecretService> {
        use dbus_secret_service::{EncryptionType, SecretService};

        // A daemon without a desktop session cannot answer Secret Service prompts.
        Ok(SecretService::connect_with_max_prompt_timeout(EncryptionType::Dh, 0)?)
    }

    #[cfg(target_os = "linux")]
    fn secret_attributes(account: &str) -> std::collections::HashMap<&str, &str> {
        // Match the attributes written by keyring's default-collection backend.
        [("service", OS_STORE_SERVICE), ("username", account), ("target", "default")].into()
    }

    #[cfg(target_os = "linux")]
    fn secret_item<'a>(service: &'a dbus_secret_service::SecretService, account: &str) -> Result<Option<dbus_secret_service::Item<'a>>> {
        let matches = service.search_items(Self::secret_attributes(account))?;
        anyhow::ensure!(matches.locked.is_empty(), "The Secret Service entry is locked.");
        anyhow::ensure!(matches.unlocked.len() <= 1, "More than one Secret Service entry matches the key.");
        Ok(matches.unlocked.into_iter().next())
    }

    #[cfg(target_os = "linux")]
    fn save_secret(account: &str, plain: &[u8]) -> Result<()> {
        let service = Self::secret_service()?;
        if let Some(item) = Self::secret_item(&service, account)? {
            item.set_secret(plain, "text/plain")?;
        } else {
            let collection = service.get_default_collection().context("Secret Service has no default collection")?;
            anyhow::ensure!(!collection.is_locked()?, "The default Secret Service collection is locked.");
            let mut attributes = Self::secret_attributes(account);
            attributes.insert("application", "rust-keyring");
            collection.create_item(&format!("Koko protected key ({account})"), attributes, plain, true, "text/plain")?;
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn read_secret(account: &str) -> Result<Option<Vec<u8>>> {
        let service = Self::secret_service()?;
        Ok(Self::secret_item(&service, account)?.map(|item| item.get_secret()).transpose()?)
    }

    fn store_recovery() -> &'static str {
        #[cfg(target_os = "macos")]
        {
            "Unlock the Keychain that holds Koko's keys and restart Koko as the same user."
        }
        #[cfg(target_os = "linux")]
        {
            "Start or unlock Secret Service in the original user's D-Bus session and restart Koko in that session."
        }
    }

    fn check_marker(marker: &[u8], plain: &[u8]) -> Result<()> {
        anyhow::ensure!(
            marker == Self::marker(plain),
            "The OS credential-store key does not match its marker. Restore the matching entry and marker from backup."
        );
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Protector for UnixProtector {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>> {
        if !Self::configured_os_store()? {
            return Ok(plain.to_vec());
        }
        let marker = Self::marker(plain);
        Self::save_secret(&Self::account(&marker)?, plain)
            .with_context(|| format!("Could not save the key in the OS credential store. {}", Self::store_recovery()))?;
        Ok(marker)
    }

    fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>> {
        if !protected.starts_with(OS_STORE_MARKER) {
            return Ok(protected.to_vec());
        }
        let mut plain = Self::read_secret(&Self::account(protected)?)
            .with_context(|| {
                format!(
                    "Could not read the key from the OS credential store. {} Headless mode does not bypass OS storage.",
                    Self::store_recovery()
                )
            })?
            .context(
                "The key is missing from the OS credential store. Use the original user's store or restore the matching entry from backup. Headless mode does not bypass OS storage.",
            )?;
        if let Err(error) = Self::check_marker(protected, &plain) {
            plain.zeroize();
            return Err(error);
        }
        Ok(plain)
    }

    fn unprotect_compat(&self, protected: &[u8]) -> Result<(Vec<u8>, bool)> {
        if protected.starts_with(OS_STORE_MARKER) {
            return Ok((self.unprotect(protected)?, false));
        }
        Ok((protected.to_vec(), Self::configured_os_store()?))
    }
}

/// The protector the platform uses. Windows always retains DPAPI. macOS uses Keychain and Linux
/// uses Secret Service when available; `KOKO_HEADLESS=1` or `KOKO_KEY_STORAGE=plaintext` selects
/// the owner-only file fallback without attempting a UI unlock. An existing OS-store marker never
/// falls back to a new key: an unavailable/locked store is an error so identity and decryptability
/// are preserved.
pub fn platform_protector() -> &'static dyn Protector {
    #[cfg(windows)]
    {
        &dpapi::Dpapi
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        static PROTECTOR: UnixProtector = UnixProtector;
        &PROTECTOR
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        &Plain
    }
}

#[cfg(windows)]
pub(crate) mod dpapi {
    use std::ptr::{null, null_mut};

    use anyhow::{Result, bail};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};

    use super::Protector;

    /// Mixed into every wrap so a blob made for another purpose of the same user does not open here.
    const ENTROPY: &[u8] = b"koko-machine-key-v1";

    /// `CryptProtectData` in the user's scope: only this Windows user, on this machine, can unwrap it.
    pub struct Dpapi;

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
    }

    /// Copy a DPAPI-allocated output blob, wipe the OS-allocated buffer, and free it.
    ///
    /// # Safety
    /// `out` must hold the result of a successful `CryptProtectData`/`CryptUnprotectData` call.
    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let len = out.cbData as usize;
        if out.pbData.is_null() {
            return Vec::new();
        }
        let bytes = if len > 0 {
            // SAFETY: `out.pbData` is non-null and valid for `len` bytes from `Crypt*Data`.
            let copied = unsafe { std::slice::from_raw_parts(out.pbData, len) }.to_vec();
            // SAFETY: `out.pbData` is writable for `len` bytes until `LocalFree`.
            unsafe { std::ptr::write_bytes(out.pbData, 0, len) };
            copied
        } else {
            Vec::new()
        };
        // SAFETY: `out.pbData` was allocated by `Crypt*Data`.
        unsafe { LocalFree(out.pbData as _) };
        bytes
    }

    impl Dpapi {
        /// Try unwrapping with application entropy; if that fails (for legacy pre-entropy blobs),
        /// retry without optional entropy. Returns `(plain_bytes, used_legacy_without_entropy)`.
        pub fn unprotect_compat(&self, protected: &[u8]) -> Result<(Vec<u8>, bool)> {
            let input = blob(protected);
            let entropy = blob(ENTROPY);
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
            // SAFETY: the blobs borrow `protected` and `ENTROPY` for the call, `out` is written by the API.
            let ok = unsafe { CryptUnprotectData(&input, null_mut(), &entropy, null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
            if ok != 0 {
                // SAFETY: the call succeeded.
                return Ok((unsafe { take(out) }, false));
            }
            let primary_err = std::io::Error::last_os_error();
            let mut legacy_out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
            // SAFETY: retry with `null()` optional entropy only to read legacy pre-entropy DPAPI blobs.
            let legacy_ok =
                unsafe { CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut legacy_out) };
            if legacy_ok != 0 {
                // SAFETY: the legacy unwrap succeeded.
                return Ok((unsafe { take(legacy_out) }, true));
            }
            bail!("CryptUnprotectData failed: {primary_err}");
        }
    }

    impl Protector for Dpapi {
        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>> {
            let input = blob(plain);
            let entropy = blob(ENTROPY);
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
            // SAFETY: the blobs borrow `plain` and `ENTROPY` for the call, `out` is written by the API.
            let ok = unsafe { CryptProtectData(&input, null(), &entropy, null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
            if ok == 0 {
                bail!("CryptProtectData failed: {}", std::io::Error::last_os_error());
            }
            // SAFETY: the call succeeded.
            Ok(unsafe { take(out) })
        }

        fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>> {
            Ok(Dpapi::unprotect_compat(self, protected)?.0)
        }

        fn unprotect_compat(&self, protected: &[u8]) -> Result<(Vec<u8>, bool)> {
            Dpapi::unprotect_compat(self, protected)
        }
    }
}

// ---- the key file ----

#[derive(Serialize, Deserialize)]
struct KeyFile {
    v: u32,
    /// Ed25519 seed, standard base64.
    signing: String,
    /// X25519 secret, standard base64.
    sealing: String,
}

fn decode_secret(label: &str, text: &str) -> Result<Zeroizing<[u8; 32]>> {
    let raw = B64
        .decode(text)
        .map(Zeroizing::new)
        .ok()
        .and_then(|decoded| <[u8; 32]>::try_from(decoded.as_slice()).ok())
        .with_context(|| format!("the {label} key in machine.key is not 32 bytes of base64"))?;
    Ok(Zeroizing::new(raw))
}

/// Where the private key file is, for a network directory.
pub fn key_path(network_dir: &Path) -> PathBuf {
    network_dir.join(KEY_FILE)
}

/// The keys in `network_dir`, or `None` when there is no key file. An unreadable or corrupt file
/// is an error.
pub fn load(network_dir: &Path) -> Result<Option<MachineKeys>> {
    load_with(network_dir, platform_protector())
}

pub(crate) fn ensure_private_unix_mode(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode =
            std::fs::metadata(path).with_context(|| format!("checking permissions on {}", path.display()))?.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            bail!("{} has overly permissive mode {mode:03o}; run chmod 600 before loading it", path.display());
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn load_with(network_dir: &Path, protector: &dyn Protector) -> Result<Option<MachineKeys>> {
    let path = key_path(network_dir);
    let stored = match std::fs::read(&path) {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("reading {}", path.display())),
    };
    ensure_private_unix_mode(&path)?;
    let (raw_plain, used_legacy) = protector.unprotect_compat(&stored).with_context(|| format!("unwrapping {}", path.display()))?;
    let plain = Zeroizing::new(raw_plain);
    let mut file: KeyFile = serde_json::from_slice(&plain).with_context(|| format!("{} is not a machine key file", path.display()))?;
    if file.v != KEY_FILE_VERSION {
        file.signing.zeroize();
        file.sealing.zeroize();
        bail!("{} has key file version {}, this build reads version {KEY_FILE_VERSION}", path.display(), file.v);
    }
    let signing = decode_secret("signing", &file.signing);
    let sealing = decode_secret("sealing", &file.sealing);
    file.signing.zeroize();
    file.sealing.zeroize();
    let (signing, sealing) = (signing?, sealing?);
    let keys = MachineKeys::from_seeds(*signing, *sealing);
    if used_legacy {
        let upgraded = Zeroizing::new(protector.protect(&plain).with_context(|| format!("upgrading {}", path.display()))?);
        write_private(network_dir, &upgraded).with_context(|| format!("persisting upgraded {}", path.display()))?;
    }
    Ok(Some(keys))
}

/// Make new keys and write them, replacing any file. This is a new identity: only the first start
/// and Rejoin call it.
pub fn create(network_dir: &Path) -> Result<MachineKeys> {
    create_with(network_dir, platform_protector())
}

pub fn create_with(network_dir: &Path, protector: &dyn Protector) -> Result<MachineKeys> {
    let keys = MachineKeys::generate();
    let mut file =
        KeyFile { v: KEY_FILE_VERSION, signing: B64.encode(keys.signing.to_bytes()), sealing: B64.encode(keys.sealing.to_bytes()) };
    let plain = Zeroizing::new(serde_json::to_vec(&file)?);
    file.signing.zeroize();
    file.sealing.zeroize();
    let stored = Zeroizing::new(protector.protect(&plain)?);
    write_private(network_dir, &stored)?;
    Ok(keys)
}

/// Delete the key file. A missing file is fine.
pub fn remove(network_dir: &Path) -> Result<()> {
    match std::fs::remove_file(key_path(network_dir)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("removing machine.key"),
    }
}

/// Write `bytes` as `machine.key` through a private temporary file, so the key is never readable
/// by another user, not even for a moment, and a crash never leaves half a key.
fn write_private(network_dir: &Path, bytes: &[u8]) -> Result<()> {
    write_private_file(network_dir, KEY_FILE, bytes)
}

/// [`write_private`] for any private file in the network directory (the secret store's `data.key`
/// uses it): 0600 in a 0700 directory, an owner-only ACL on Windows, atomic by rename.
pub(crate) fn write_private_file(network_dir: &Path, file_name: &str, bytes: &[u8]) -> Result<()> {
    std::fs::create_dir_all(network_dir).with_context(|| format!("creating {}", network_dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(network_dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let target = network_dir.join(file_name);
    let temp = network_dir.join(format!("{file_name}.tmp"));
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).with_context(|| format!("creating {}", temp.display()))?;
        #[cfg(unix)]
        {
            // `mode` only applies when the file is created; a leftover temp file keeps its old mode.
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    #[cfg(windows)]
    restrict_to_current_user(&temp).with_context(|| format!("restricting ACL on {}", target.display()))?;
    std::fs::rename(&temp, &target).with_context(|| format!("writing {}", target.display()))?;
    Ok(())
}

/// Replace the file's inherited ACL with one that admits only the current user, named by its SID: the
/// `USERDOMAIN\\USERNAME` spelling is the workgroup, not the machine, in an SSH or service session.
#[cfg(windows)]
pub(crate) fn restrict_to_current_user(path: &Path) -> std::io::Result<()> {
    use koko_protocol::process::NoWindow;

    // `"machine\\user","S-1-5-21-…"`
    let whoami = std::process::Command::new("whoami").no_window().args(["/user", "/fo", "csv", "/nh"]).output()?;
    let sid = String::from_utf8_lossy(&whoami.stdout)
        .trim()
        .rsplit(',')
        .next()
        .map(|sid| sid.trim().trim_matches('"').to_string())
        .filter(|sid| sid.starts_with("S-1-"))
        .ok_or_else(|| std::io::Error::other("whoami did not say who the current user is"))?;
    let output = std::process::Command::new("icacls")
        .no_window()
        .arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{sid}:F"))
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(format!("icacls refused to restrict the file ({})", output.status)))
    }
}

#[cfg(test)]
mod tests {
    use super::super::testutil::TempDir;
    use super::*;

    /// Stands in for DPAPI on any OS: reversible, and different from the plain JSON.
    struct Scramble;

    impl Protector for Scramble {
        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>> {
            Ok(plain.iter().rev().map(|b| b ^ 0x5a).collect())
        }

        fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>> {
            Ok(protected.iter().rev().map(|b| b ^ 0x5a).collect())
        }
    }

    struct LegacyScramble;

    impl Protector for LegacyScramble {
        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>> {
            Ok(plain.iter().map(|byte| byte ^ 0xa5).collect())
        }

        fn unprotect(&self, protected: &[u8]) -> Result<Vec<u8>> {
            if serde_json::from_slice::<serde_json::Value>(protected).is_ok() {
                Ok(protected.to_vec())
            } else {
                Ok(protected.iter().map(|byte| byte ^ 0xa5).collect())
            }
        }

        fn unprotect_compat(&self, protected: &[u8]) -> Result<(Vec<u8>, bool)> {
            Ok((self.unprotect(protected)?, protected.starts_with(b"{")))
        }
    }

    fn temp() -> TempDir {
        TempDir::new("keys")
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn headless_requires_an_explicit_opt_in() {
        use std::ffi::OsStr;

        for value in [None, Some(""), Some("0"), Some("false")] {
            assert!(UnixProtector::use_os_store(None, value.map(OsStr::new)).unwrap());
        }
        assert!(!UnixProtector::use_os_store(None, Some("1".as_ref())).unwrap());
        assert!(!UnixProtector::use_os_store(Some("plaintext".as_ref()), None).unwrap());
        assert!(UnixProtector::use_os_store(Some("keyring".as_ref()), Some("1".as_ref())).unwrap());
        assert!(UnixProtector::use_os_store(Some("false".as_ref()), Some("1".as_ref())).is_err());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn os_marker_rejects_a_different_os_store_value() {
        let marker = UnixProtector::marker(b"original key");
        UnixProtector::check_marker(&marker, b"original key").unwrap();
        assert!(UnixProtector::check_marker(&marker, b"other key").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn private_key_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        write_private_file(&net, KEY_FILE, b"first").unwrap();
        assert_eq!(std::fs::metadata(&net).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(key_path(&net)).unwrap().permissions().mode() & 0o777, 0o600);
        // A file left readable by an older build is tightened again on rewrite.
        std::fs::set_permissions(key_path(&net), std::fs::Permissions::from_mode(0o644)).unwrap();
        write_private_file(&net, KEY_FILE, b"second").unwrap();
        assert_eq!(std::fs::metadata(key_path(&net)).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read(key_path(&net)).unwrap(), b"second");
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_wraps_the_key_and_private_file_acl_is_owner_only() {
        let plain = b"synthetic machine key material";
        let protected = platform_protector().protect(plain).unwrap();
        assert_ne!(protected, plain.to_vec());
        assert!(!protected.windows(plain.len()).any(|window| window == plain));
        assert_eq!(platform_protector().unprotect(&protected).unwrap(), plain.to_vec());
        let mut tampered = protected.clone();
        *tampered.last_mut().unwrap() ^= 0xff;
        assert!(platform_protector().unprotect(&tampered).is_err(), "a tampered DPAPI blob must not open");

        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        write_private_file(&net, KEY_FILE, &protected).unwrap();
        let output = std::process::Command::new("icacls").arg(key_path(&net)).output().unwrap();
        assert!(output.status.success(), "icacls failed: {}", String::from_utf8_lossy(&output.stderr));
        let acl = String::from_utf8_lossy(&output.stdout);
        for broad in ["Everyone", "BUILTIN\\Users", "Authenticated Users"] {
            assert!(!acl.contains(broad), "private key file admits {broad}: {acl}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_round_trips_a_protected_key() {
        // Unique key material, so the Keychain account cannot collide with a real key or a parallel run.
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let plain = format!("synthetic key {} {nanos}", std::process::id());
        let marker = UnixProtector::marker(plain.as_bytes());
        let account = UnixProtector::account(&marker).unwrap();
        UnixProtector::save_secret(&account, plain.as_bytes()).unwrap();
        let opened = UnixProtector.unprotect(&marker);
        let deleted = UnixProtector::delete_secret(&account);
        assert_eq!(opened.unwrap(), plain.as_bytes());
        deleted.unwrap();
        assert_eq!(UnixProtector::read_secret(&account).unwrap(), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an isolated Secret Service session"]
    fn isolated_secret_service_preserves_machine_keys_secrets_and_backup() {
        use crate::secret_store::{DATA_KEY_FILE, SecretStore};
        use koko_store::Store;

        assert_eq!(std::env::var("KOKO_TEST_ISOLATED_SECRET_SERVICE").as_deref(), Ok("1"));
        let service = UnixProtector::secret_service().unwrap();
        let collection = service.get_default_collection().unwrap();
        assert_eq!(collection.get_label().unwrap(), "Koko isolated test");
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let db = dir.path().join("test.sqlite");
        let settings = dir.path().join("settings.json");
        let original = br#"{"providers":{"opencode":{"env":{"OPENAI_API_KEY":"synthetic fixture"}}}}"#;
        std::fs::write(&settings, original).unwrap();
        let made = create_with(&net, &Plain).unwrap();
        let legacy = SecretStore::open_with(Store::open(&db).unwrap(), &net, &Plain).unwrap();
        let backup = legacy.migrate_settings_file(&settings).unwrap().backup.unwrap();
        drop(legacy);

        let migrated = load(&net).unwrap().unwrap();
        assert_eq!(migrated.signing_public(), made.signing_public());
        assert_eq!(migrated.sealing_public(), made.sealing_public());
        drop(SecretStore::open(Store::open(&db).unwrap(), &net).unwrap());
        let marker = std::fs::read(key_path(&net)).unwrap();
        assert!(marker.starts_with(OS_STORE_MARKER));
        assert!(std::fs::read(net.join(DATA_KEY_FILE)).unwrap().starts_with(OS_STORE_MARKER));

        let restarted = load(&net).unwrap().unwrap();
        assert_eq!(restarted.signing_public(), made.signing_public());
        assert_eq!(restarted.sealing_public(), made.sealing_public());
        let secrets = SecretStore::open(Store::open(&db).unwrap(), &net).unwrap();
        assert_eq!(secrets.get("provider.opencode.OPENAI_API_KEY").unwrap().unwrap().expose(), "synthetic fixture");
        assert_eq!(secrets.read_settings_backup(&backup).unwrap().as_bytes(), original);

        let account = UnixProtector::account(&marker).unwrap();
        UnixProtector::secret_item(&service, &account).unwrap().unwrap().delete().unwrap();
        let error = format!("{:#}", load(&net).unwrap_err());
        assert!(error.contains("restore the matching entry from backup"), "{error}");
        assert_eq!(std::fs::read(key_path(&net)).unwrap(), marker);

        let legacy_network = dir.path().join("legacy");
        create_with(&legacy_network, &Plain).unwrap();
        let legacy_key = std::fs::read(key_path(&legacy_network)).unwrap();
        let data_key = net.join(DATA_KEY_FILE);
        let data_marker = std::fs::read(&data_key).unwrap();
        let rewritten = std::fs::read(&settings).unwrap();
        collection.lock().unwrap();
        let error = format!("{:#}", SecretStore::open(Store::open(&db).unwrap(), &net).unwrap_err());
        assert!(error.contains("unlock Secret Service") && error.contains("entry is locked"), "{error}");
        assert_eq!(std::fs::read(&data_key).unwrap(), data_marker);
        assert_eq!(std::fs::read(&settings).unwrap(), rewritten);
        let error = format!("{:#}", load(&legacy_network).unwrap_err());
        assert!(error.contains("collection is locked"), "{error}");
        assert_eq!(std::fs::read(key_path(&legacy_network)).unwrap(), legacy_key);
    }

    #[test]
    fn keys_round_trip_through_the_file() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        assert!(load(&net).unwrap().is_none());
        let made = create(&net).unwrap();
        let again = load(&net).unwrap().expect("the key file was written");
        assert_eq!(made.signing_public(), again.signing_public());
        assert_eq!(made.sealing_public(), again.sealing_public());
        assert_eq!(made.fingerprint(), again.fingerprint());
        // The same private halves: what one signs, the other's public key verifies, and the other's
        // sealing secret agrees with the first's public key.
        let signature = made.sign(b"hello");
        verify_signature(&again.signing_public_b64(), b"hello", &signature).unwrap();
        let theirs = SealingPublicKey::from(&StaticSecret::from([7u8; 32]));
        assert_eq!(made.sealing_secret().diffie_hellman(&theirs).to_bytes(), again.sealing_secret().diffie_hellman(&theirs).to_bytes());
    }

    #[test]
    fn explicit_create_replaces_the_identity() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let first = create(&net).unwrap();
        let replaced = create(&net).unwrap();
        assert_ne!(first.signing_public(), replaced.signing_public(), "Rejoin makes a new identity");
        assert_eq!(load(&net).unwrap().unwrap().signing_public(), replaced.signing_public());
        remove(&net).unwrap();
        remove(&net).unwrap();
        assert!(load(&net).unwrap().is_none());
    }

    #[test]
    fn a_protector_wraps_the_file_and_round_trips() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let made = create_with(&net, &Scramble).unwrap();
        let on_disk = std::fs::read(key_path(&net)).unwrap();
        assert!(serde_json::from_slice::<serde_json::Value>(&on_disk).is_err(), "the file is not plain JSON");
        assert!(!String::from_utf8_lossy(&on_disk).contains("signing"));
        let loaded = load_with(&net, &Scramble).unwrap().unwrap();
        assert_eq!(made.signing_public(), loaded.signing_public());
        // The wrong protector does not produce a key.
        assert!(load_with(&net, &Plain).is_err());
    }

    #[test]
    fn legacy_plaintext_migration_keeps_identity_across_restart() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let made = MachineKeys::generate();
        let plain = serde_json::to_vec(&KeyFile {
            v: KEY_FILE_VERSION,
            signing: B64.encode(made.signing.to_bytes()),
            sealing: B64.encode(made.sealing.to_bytes()),
        })
        .unwrap();
        write_private_file(&net, KEY_FILE, &plain).unwrap();

        let loaded = load_with(&net, &LegacyScramble).unwrap().unwrap();
        assert_eq!(loaded.signing_public(), made.signing_public());
        assert_eq!(loaded.sealing_public(), made.sealing_public());
        let migrated = std::fs::read(key_path(&net)).unwrap();
        assert_ne!(migrated, plain, "the legacy plaintext was replaced atomically");
        assert!(serde_json::from_slice::<serde_json::Value>(&migrated).is_err());
        let restarted = load_with(&net, &LegacyScramble).unwrap().unwrap();
        assert_eq!(restarted.signing_public(), made.signing_public());
        assert_eq!(restarted.sealing_public(), made.sealing_public());
    }

    #[test]
    fn a_damaged_key_file_is_an_error_not_a_new_identity() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let made = create(&net).unwrap();
        let path = key_path(&net);
        std::fs::write(&path, b"{ not json").unwrap();
        assert!(load(&net).is_err());
        std::fs::write(&path, platform_protector().protect(br#"{"v":1,"signing":"AAAA","sealing":"AAAA"}"#).unwrap()).unwrap();
        assert!(load(&net).is_err(), "short secrets are refused");
        let unsupported = platform_protector().protect(br#"{"v":9,"signing":"AAAA","sealing":"AAAA"}"#).unwrap();
        std::fs::write(&path, &unsupported).unwrap();
        assert!(load(&net).unwrap_err().to_string().contains("version 9"));
        // Nothing replaced it.
        assert_eq!(std::fs::read(&path).unwrap(), unsupported);
        let _ = made;
    }

    #[cfg(unix)]
    #[test]
    fn the_key_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        create(&net).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&key_path(&net)), 0o600);
        assert_eq!(mode(&net), 0o700);
        // A leftover world-readable temp file does not leak the next key.
        let temp_file = net.join(format!("{KEY_FILE}.tmp"));
        std::fs::write(&temp_file, b"old").unwrap();
        std::fs::set_permissions(&temp_file, std::fs::Permissions::from_mode(0o644)).unwrap();
        create(&net).unwrap();
        assert_eq!(mode(&key_path(&net)), 0o600);
        assert!(!temp_file.exists(), "the temp file was renamed over the key");
    }

    #[test]
    fn signatures_are_checked_strictly() {
        let keys = MachineKeys::generate();
        let other = MachineKeys::generate();
        let signature = keys.sign(b"message");
        assert_eq!(signature.len(), 64);
        verify_signature(&keys.signing_public_b64(), b"message", &signature).unwrap();
        assert_eq!(verify_signature(&keys.signing_public_b64(), b"other", &signature), Err(KeyError::Mismatch));
        assert_eq!(verify_signature(&other.signing_public_b64(), b"message", &signature), Err(KeyError::Mismatch));
        assert_eq!(verify_signature(&keys.signing_public_b64(), b"message", &signature[..63]), Err(KeyError::BadSignature));
        assert_eq!(verify_signature("not base64!", b"message", &signature), Err(KeyError::BadPublicKey));
        assert_eq!(verify_signature(&B64.encode([1u8; 7]), b"message", &signature), Err(KeyError::BadPublicKey));
        // The identity point is a small-order key: strict verification refuses it.
        let mut identity = [0u8; 32];
        identity[0] = 1;
        assert!(verify_signature(&B64.encode(identity), b"message", &[0u8; 64]).is_err());
    }

    #[test]
    fn the_fingerprint_is_sixteen_hex_characters_of_the_key_hash() {
        let keys = MachineKeys::generate();
        let fingerprint = keys.fingerprint();
        assert_eq!(fingerprint.len(), 16);
        assert!(fingerprint.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        let full: String = Sha256::digest(keys.signing_public()).iter().map(|b| format!("{b:02x}")).collect();
        assert!(full.starts_with(&fingerprint));
        assert_ne!(fingerprint, MachineKeys::generate().fingerprint());
        assert!(!format!("{keys:?}").contains(&keys.signing_public_b64()), "Debug never prints key material");
    }

    #[cfg(unix)]
    #[test]
    fn unix_refuses_permissive_key_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        create(&net).unwrap();
        let path = key_path(&net);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let err = load(&net).unwrap_err();
        assert!(err.to_string().contains("chmod 600"), "{err}");
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_wraps_and_unwraps_the_key_file() {
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let made = create_with(&net, &dpapi::Dpapi).unwrap();
        let on_disk = std::fs::read(key_path(&net)).unwrap();
        assert!(!String::from_utf8_lossy(&on_disk).contains("signing"), "the key JSON is wrapped");
        let loaded = load_with(&net, &dpapi::Dpapi).unwrap().unwrap();
        assert_eq!(made.signing_public(), loaded.signing_public());
        assert_eq!(made.sealing_public(), loaded.sealing_public());
        // The platform path is DPAPI too.
        assert_eq!(load(&net).unwrap().unwrap().signing_public(), made.signing_public());
        assert!(load_with(&net, &Plain).is_err(), "the wrapped file is not readable as plain JSON");
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_binds_application_entropy_and_unprotects_legacy_blobs() {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        };

        let secret = br#"{"v":1,"test":"entropy"}"#;
        let protected = dpapi::Dpapi.protect(secret).unwrap();

        // Raw CryptUnprotectData without optional entropy must fail to open an entropy-bound blob.
        let input = CRYPT_INTEGER_BLOB { cbData: protected.len() as u32, pbData: protected.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: borrows `protected` and checks failure when entropy is omitted.
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        assert_eq!(ok, 0, "entropy-bound DPAPI blob must not unwrap without ENTROPY");

        // Legacy DPAPI blobs written without optional entropy remain readable during migration.
        let plain_in = CRYPT_INTEGER_BLOB { cbData: secret.len() as u32, pbData: secret.as_ptr() as *mut u8 };
        let mut legacy_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: creates a legacy user-scoped DPAPI blob with null optional entropy.
        let prot_ok = unsafe {
            CryptProtectData(
                &plain_in,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut legacy_blob,
            )
        };
        assert_ne!(prot_ok, 0);
        // SAFETY: valid buffer returned from CryptProtectData.
        let legacy_bytes = unsafe { std::slice::from_raw_parts(legacy_blob.pbData, legacy_blob.cbData as usize) }.to_vec();
        // SAFETY: free OS buffer.
        unsafe { LocalFree(legacy_blob.pbData as _) };
        let (unwrapped, used_legacy) = dpapi::Dpapi.unprotect_compat(&legacy_bytes).unwrap();
        assert!(used_legacy);
        assert_eq!(unwrapped.as_slice(), secret);

        // Auto-upgrade on load: legacy entropy-less machine.key is unwrapped and persisted under ENTROPY.
        let dir = temp();
        let net = dir.path().join(NETWORK_DIR);
        let keys = MachineKeys::generate();
        let plain_key_json = serde_json::to_vec(&KeyFile {
            v: KEY_FILE_VERSION,
            signing: B64.encode(keys.signing.to_bytes()),
            sealing: B64.encode(keys.sealing.to_bytes()),
        })
        .unwrap();
        let legacy_key_in = CRYPT_INTEGER_BLOB { cbData: plain_key_json.len() as u32, pbData: plain_key_json.as_ptr() as *mut u8 };
        let mut legacy_key_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        assert_ne!(
            unsafe {
                CryptProtectData(
                    &legacy_key_in,
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut legacy_key_blob,
                )
            },
            0
        );
        let legacy_key_bytes = unsafe { std::slice::from_raw_parts(legacy_key_blob.pbData, legacy_key_blob.cbData as usize) }.to_vec();
        unsafe { LocalFree(legacy_key_blob.pbData as _) };
        write_private_file(&net, KEY_FILE, &legacy_key_bytes).unwrap();

        let reloaded = load(&net).unwrap().unwrap();
        assert_eq!(reloaded.signing_public(), keys.signing_public());
        let upgraded_on_disk = std::fs::read(key_path(&net)).unwrap();
        assert_ne!(upgraded_on_disk, legacy_key_bytes, "legacy blob was re-wrapped with ENTROPY");
        let upgraded_in = CRYPT_INTEGER_BLOB { cbData: upgraded_on_disk.len() as u32, pbData: upgraded_on_disk.as_ptr() as *mut u8 };
        let mut upgraded_out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        assert_eq!(
            unsafe {
                CryptUnprotectData(
                    &upgraded_in,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut upgraded_out,
                )
            },
            0,
            "upgraded file on disk now requires ENTROPY"
        );
    }
}
