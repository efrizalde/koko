// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Pal packages (#248): the `.kokopal` file a Pal is exported to and installed from, ported
//! from the upstream native bot package (`main/bot-import/nativePackage.ts`) and its export, adapted
//! to one JSON file because Koko ships no zip reader.
//!
//! - [`parse_package_text`] checks a package completely before anything is written: format and
//!   version, file paths, per-file and total size caps, the SHA-256 of every file against
//!   `integrity` (both ways), skills with a `SKILL.md`, memory entries that pass the memory
//!   rules (no secrets), routines switched off.
//! - [`PalService::build_package`] exports a Pal. Memory entries only when asked, what the Pal
//!   knows about the user only when asked, never a model (a model is chosen per computer).
//!   Anything a budget or a rule leaves out is a gap in the result.
//! - [`PalService::install_parsed`] makes a new Pal from a package. Its routines are handed back
//!   for the orchestrator to add, switched off. A failure removes the half-made Pal.
//! - [`PalService::update_parsed`] brings a newer version of the package a Pal came from. The
//!   Pal's folder keeps `.package.json`: the package id, version and the hash of everything the
//!   package last brought. A field or file the user changed since is kept; memory, what the Pal
//!   knows about the user, its conversations, capabilities and routine choices are never
//!   touched; new routines arrive switched off.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use chrono::Utc;
use koko_protocol::{
    MEMORY_BODY_HARD_BYTES, MemoryScope, PAL_AVATAR_MAX_BYTES, PAL_NAME_MAX_CHARS, PAL_PACKAGE_CONTENT_MAX_BYTES, PAL_PACKAGE_EXTENSION,
    PAL_PACKAGE_FILE_MAX_BYTES, PAL_PACKAGE_FORMAT, PAL_PACKAGE_FORMAT_VERSION, PAL_PACKAGE_MAX_BYTES, PAL_PACKAGE_MAX_FILES,
    PAL_PACKAGE_MAX_ROUTINES, PAL_PACKAGE_WELCOME_MAX_CHARS, Pal, PalAvatar, PalCapabilities, PalGapKind, PalId, PalPackage,
    PalPackageCapabilities, PalPackageEncoding, PalPackageFile, PalPackageInstalled, PalPackageOrigin, PalPackageRoutine,
    PalPackageSkillInfo, PalPackageSummary, PalProfile, PalTransferGap, PalVersionSource,
};
use sha2::{Digest, Sha256};

use super::{PalError, PalResult, PalService, check_profile, folder, prompt};
use crate::pal_memory::MemoryEngine;

/// Where a Pal installed from a package keeps its origin and baseline.
pub(crate) const ORIGIN_FILE: &str = ".package.json";
const SOUL_PATH: &str = "SOUL.md";
const SYSTEM_PROMPT_PATH: &str = "system_prompt.md";
const USER_PATH: &str = "memories/USER.md";
const MAX_PATH_CHARS: usize = 200;
const MAX_PATH_DEPTH: usize = 8;
const MAX_ROUTINE_NAME_CHARS: usize = 100;
const MAX_ROUTINE_PROMPT_CHARS: usize = 8_000;
const MAX_VERSION_CHARS: usize = 32;
const MAX_PACKAGE_ID_CHARS: usize = 80;

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn gap(kind: PalGapKind, item: impl Into<String>, reason: impl Into<String>) -> PalTransferGap {
    PalTransferGap { kind, item: item.into(), reason: reason.into() }
}

fn invalid(message: impl Into<String>) -> PalError {
    PalError::Invalid(message.into())
}

/// What a package is read for. A package's routines must be off; a move keeps the user's choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PackageUse {
    Package,
    Transfer,
}

/// What one bundled file is.
#[derive(Debug, Clone, PartialEq, Eq)]
enum FileRole {
    Soul,
    SystemPrompt,
    UserContext,
    Memory,
    Knowledge(String),
    Skill(String),
    Avatar(&'static str),
}

fn valid_slug(slug: &str, max: usize, underscore: bool) -> bool {
    let mut chars = slug.chars();
    matches!(chars.next(), Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit())
        && slug.chars().count() <= max
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || (underscore && ch == '_'))
}

fn valid_package_id(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit())
        && id.chars().count() <= MAX_PACKAGE_ID_CHARS
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '.')
}

fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.chars().count() <= MAX_VERSION_CHARS
        && version.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '+'))
}

/// The role of `path`, or why it may not be in a package.
fn file_role(path: &str) -> PalResult<FileRole> {
    let refuse = || invalid(format!("The package holds a file it may not bring: {path}."));
    if path.is_empty()
        || path.chars().count() > MAX_PATH_CHARS
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
    {
        return Err(refuse());
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() > MAX_PATH_DEPTH || segments.iter().any(|segment| segment.is_empty() || *segment == "." || *segment == "..") {
        return Err(refuse());
    }
    match segments.as_slice() {
        [SOUL_PATH] => Ok(FileRole::Soul),
        [SYSTEM_PROMPT_PATH] => Ok(FileRole::SystemPrompt),
        ["avatar.png"] => Ok(FileRole::Avatar("image/png")),
        ["avatar.jpg"] => Ok(FileRole::Avatar("image/jpeg")),
        ["avatar.webp"] => Ok(FileRole::Avatar("image/webp")),
        ["memories", "USER.md"] => Ok(FileRole::UserContext),
        ["memories", file] if file.ends_with(".md") => Ok(FileRole::Memory),
        ["knowledge", file] => match file.strip_suffix(".md") {
            Some(slug) if valid_slug(slug, 64, true) => Ok(FileRole::Knowledge(slug.to_string())),
            _ => Err(refuse()),
        },
        ["skills", slug, _, ..] if valid_slug(slug, 64, false) && !segments[2..].iter().any(|segment| segment.starts_with('.')) => {
            Ok(FileRole::Skill((*slug).to_string()))
        }
        _ => Err(refuse()),
    }
}

/// A package that passed every check, with its files decoded.
#[derive(Debug, Clone)]
pub(crate) struct ParsedPackage {
    /// The manifest without its files.
    pub manifest: PalPackage,
    pub files: BTreeMap<String, Vec<u8>>,
    pub content_bytes: u64,
}

impl ParsedPackage {
    fn text(&self, path: &str) -> Option<String> {
        self.files.get(path).and_then(|bytes| String::from_utf8(bytes.clone()).ok())
    }

    fn soul(&self) -> String {
        self.text(SOUL_PATH).unwrap_or_default()
    }

    fn system_prompt(&self) -> String {
        self.text(SYSTEM_PROMPT_PATH).unwrap_or_default()
    }

    fn user_context(&self) -> Option<String> {
        self.text(USER_PATH)
    }

    fn avatar_image(&self) -> Option<(&'static str, &[u8])> {
        self.files.iter().find_map(|(path, bytes)| match file_role(path) {
            Ok(FileRole::Avatar(mime)) => Some((mime, bytes.as_slice())),
            _ => None,
        })
    }

    /// Skill files by skill, each as its path inside the skill folder.
    fn skills(&self) -> BTreeMap<String, Vec<(String, &[u8])>> {
        let mut skills: BTreeMap<String, Vec<(String, &[u8])>> = BTreeMap::new();
        for (path, bytes) in &self.files {
            if let Ok(FileRole::Skill(slug)) = file_role(path) {
                let inner = path.splitn(3, '/').nth(2).unwrap_or_default().to_string();
                skills.entry(slug).or_default().push((inner, bytes.as_slice()));
            }
        }
        skills
    }

    fn memories(&self) -> Vec<(String, String)> {
        self.files
            .iter()
            .filter(|(path, _)| file_role(path) == Ok(FileRole::Memory))
            .filter_map(|(path, bytes)| {
                let name = path.strip_prefix("memories/")?.to_string();
                Some((name, String::from_utf8(bytes.clone()).ok()?))
            })
            .collect()
    }

    /// Knowledge documents: slug, title (first heading or the slug) and body.
    fn knowledge(&self) -> Vec<(String, String, String)> {
        self.files
            .iter()
            .filter_map(|(path, bytes)| match file_role(path) {
                Ok(FileRole::Knowledge(slug)) => {
                    let text = String::from_utf8(bytes.clone()).ok()?;
                    let title = knowledge_title(&slug, &text);
                    Some((slug, title, text.trim().to_string()))
                }
                _ => None,
            })
            .collect()
    }
}

fn knowledge_title(slug: &str, text: &str) -> String {
    text.lines()
        .find_map(|line| line.trim().strip_prefix("# ").map(|title| title.trim().to_string()))
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| slug.replace(['-', '_'], " "))
}

/// A `SKILL.md`'s `name` and `description` front matter.
fn skill_front(slug: &str, text: &str) -> (String, String) {
    let (mut name, mut description) = (slug.to_string(), String::new());
    if let Some(front) = text.strip_prefix("---").and_then(|rest| rest.split_once("\n---")).map(|(front, _)| front) {
        for line in front.lines() {
            if let Some(value) = line.strip_prefix("name:") {
                name = value.trim().trim_matches('"').to_string();
            } else if let Some(value) = line.strip_prefix("description:") {
                description = value.trim().trim_matches('"').to_string();
            }
        }
    }
    (name, description)
}

/// Read and check a package file's text.
pub(crate) fn parse_package_text(text: &str, usage: PackageUse) -> PalResult<ParsedPackage> {
    if text.len() > PAL_PACKAGE_MAX_BYTES {
        return Err(invalid(format!("This package is {} bytes; the limit is {PAL_PACKAGE_MAX_BYTES}.", text.len())));
    }
    let manifest: PalPackage = serde_json::from_str(text).map_err(|_| invalid("This file is not a Koko Pal package."))?;
    parse_package(manifest, usage)
}

/// Check a package completely and decode its files.
pub(crate) fn parse_package(mut manifest: PalPackage, usage: PackageUse) -> PalResult<ParsedPackage> {
    if manifest.format != PAL_PACKAGE_FORMAT {
        return Err(invalid("This file is not a Koko Pal package."));
    }
    if manifest.format_version == 0 || manifest.format_version > PAL_PACKAGE_FORMAT_VERSION {
        return Err(invalid(format!("This package needs a newer Koko (package format {}).", manifest.format_version)));
    }
    if !valid_package_id(&manifest.package_id) {
        return Err(invalid("The package id must be lowercase letters, digits, dots and dashes."));
    }
    if !valid_version(&manifest.package_version) {
        return Err(invalid("The package version must be short, such as 1.2.0."));
    }
    if manifest.files.len() > PAL_PACKAGE_MAX_FILES {
        return Err(invalid(format!("The package brings {} files; the limit is {PAL_PACKAGE_MAX_FILES}.", manifest.files.len())));
    }
    if let Some(welcome) = &manifest.welcome
        && welcome.chars().count() > PAL_PACKAGE_WELCOME_MAX_CHARS
    {
        return Err(invalid(format!("The welcome is longer than {PAL_PACKAGE_WELCOME_MAX_CHARS} characters.")));
    }
    if matches!(manifest.avatar, Some(PalAvatar::Image { .. })) {
        return Err(invalid("An image avatar travels as the avatar file in the package."));
    }
    if manifest.routines.len() > PAL_PACKAGE_MAX_ROUTINES {
        return Err(invalid(format!("The package brings {} routines; the limit is {PAL_PACKAGE_MAX_ROUTINES}.", manifest.routines.len())));
    }
    for routine in &manifest.routines {
        if routine.name.trim().is_empty() || routine.name.chars().count() > MAX_ROUTINE_NAME_CHARS {
            return Err(invalid("Every routine needs a name of at most 100 characters."));
        }
        if routine.prompt.trim().is_empty() || routine.prompt.chars().count() > MAX_ROUTINE_PROMPT_CHARS {
            return Err(invalid(format!("The routine {} needs a prompt of at most {MAX_ROUTINE_PROMPT_CHARS} characters.", routine.name)));
        }
        if usage == PackageUse::Package && routine.enabled {
            return Err(invalid(format!("The routine {} must arrive switched off.", routine.name)));
        }
    }
    let mut files = BTreeMap::new();
    let mut content_bytes: u64 = 0;
    let mut avatars = 0;
    for PalPackageFile { path, encoding, content } in std::mem::take(&mut manifest.files) {
        let role = file_role(&path)?;
        let bytes = match encoding {
            PalPackageEncoding::Utf8 => content.into_bytes(),
            PalPackageEncoding::Base64 => base64::engine::general_purpose::STANDARD
                .decode(content.trim())
                .map_err(|_| invalid(format!("The package is damaged: {path} is not valid base64.")))?,
        };
        let cap = if matches!(role, FileRole::Avatar(_)) { PAL_AVATAR_MAX_BYTES } else { PAL_PACKAGE_FILE_MAX_BYTES };
        if bytes.len() > cap {
            return Err(invalid(format!("{path} is {} bytes; the limit is {cap}.", bytes.len())));
        }
        content_bytes += bytes.len() as u64;
        if content_bytes > PAL_PACKAGE_CONTENT_MAX_BYTES as u64 {
            return Err(invalid(format!("The package's files add up to more than {PAL_PACKAGE_CONTENT_MAX_BYTES} bytes.")));
        }
        match manifest.integrity.get(&path) {
            Some(expected) if expected.eq_ignore_ascii_case(&sha256_hex(&bytes)) => {}
            Some(_) => return Err(invalid(format!("The package is damaged: {path} does not match its checksum."))),
            None => return Err(invalid(format!("The package is damaged: {path} has no checksum."))),
        }
        match &role {
            FileRole::Avatar(mime) => {
                avatars += 1;
                if !image_matches(mime, &bytes) {
                    return Err(invalid(format!("{path} is not a {mime} image.")));
                }
            }
            _ => {
                let text =
                    std::str::from_utf8(&bytes).map_err(|_| invalid(format!("{path} must be text; binary files are not brought.")))?;
                match &role {
                    FileRole::Memory => {
                        let name = path.strip_prefix("memories/").unwrap_or(&path);
                        MemoryEngine::check_entry_file(name, text).map_err(|error| invalid(format!("{path} was refused: {error}.")))?;
                    }
                    FileRole::Knowledge(_) if text.trim().is_empty() || text.trim().len() > MEMORY_BODY_HARD_BYTES => {
                        return Err(invalid(format!("{path} must hold text of at most {MEMORY_BODY_HARD_BYTES} bytes.")));
                    }
                    _ => {}
                }
            }
        }
        if files.insert(path.clone(), bytes).is_some() {
            return Err(invalid(format!("The package brings {path} twice.")));
        }
    }
    if avatars > 1 {
        return Err(invalid("The package brings more than one avatar image."));
    }
    if let Some(extra) = manifest.integrity.keys().find(|path| !files.contains_key(*path)) {
        return Err(invalid(format!("The package is damaged: it lists {extra} but does not bring it.")));
    }
    let parsed = ParsedPackage { manifest, files, content_bytes };
    for (slug, skill_files) in parsed.skills() {
        if !skill_files.iter().any(|(inner, _)| inner == "SKILL.md") {
            return Err(invalid(format!("The skill {slug} has no SKILL.md.")));
        }
    }
    let profile = PalProfile {
        name: parsed.manifest.name.trim().to_string(),
        description: parsed.manifest.description.trim().to_string(),
        avatar: parsed.manifest.avatar.clone().unwrap_or_default(),
        hue: parsed.manifest.hue,
        soul: parsed.soul(),
        user_context: parsed.user_context().unwrap_or_default(),
        system_prompt: parsed.system_prompt(),
        capabilities: PalCapabilities::default(),
    };
    check_profile(&profile)?;
    Ok(parsed)
}

fn image_matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/webp" => bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// What a package holds and asks for.
pub(crate) fn summarize(parsed: &ParsedPackage, installed: Option<PalPackageInstalled>) -> PalPackageSummary {
    let manifest = &parsed.manifest;
    let skills = parsed
        .skills()
        .into_iter()
        .map(|(slug, files)| {
            let text = files.iter().find(|(inner, _)| inner == "SKILL.md").and_then(|(_, bytes)| std::str::from_utf8(bytes).ok());
            let (name, description) = skill_front(&slug, text.unwrap_or_default());
            PalPackageSkillInfo { slug, name, description, files: files.len() as u32 }
        })
        .collect();
    PalPackageSummary {
        package_id: manifest.package_id.clone(),
        package_version: manifest.package_version.clone(),
        format_version: manifest.format_version,
        name: manifest.name.trim().to_string(),
        description: manifest.description.trim().to_string(),
        avatar: manifest.avatar.clone(),
        hue: manifest.hue,
        has_image: parsed.avatar_image().is_some(),
        soul_chars: parsed.soul().chars().count() as u32,
        has_system_prompt: !parsed.system_prompt().trim().is_empty(),
        includes_user_context: parsed.user_context().is_some_and(|text| !text.trim().is_empty()),
        capabilities: manifest.capabilities.clone(),
        skills,
        knowledge: parsed.knowledge().into_iter().map(|(_, title, _)| title).collect(),
        memories: parsed.memories().len() as u32,
        routines: manifest.routines.clone(),
        welcome: manifest.welcome.clone(),
        file_count: parsed.files.len() as u32,
        content_bytes: parsed.content_bytes,
        installed,
    }
}

/// `pal-name` from a display name, for a package exported without an origin.
fn slug_of(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_end_matches('-').chars().take(60).collect();
    if slug.is_empty() { "pal".to_string() } else { format!("pal-{slug}") }
}

/// A file name for an exported package.
pub(crate) fn package_file_name(name: &str) -> String {
    let cleaned: String =
        name.chars().filter(|ch| !ch.is_control() && !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')).collect();
    let stem: String = cleaned.trim().trim_start_matches('.').chars().take(80).collect();
    let stem = if stem.trim().is_empty() { "Pal".to_string() } else { stem.trim().to_string() };
    format!("{stem}.{PAL_PACKAGE_EXTENSION}")
}

/// Compare two package versions part by part, numbers as numbers.
fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = |version: &str| -> Vec<String> { version.split(['.', '-', '+']).map(str::to_string).collect() };
    let (left, right) = (parts(a), parts(b));
    for index in 0..left.len().max(right.len()) {
        let (x, y) = (left.get(index).map(String::as_str).unwrap_or("0"), right.get(index).map(String::as_str).unwrap_or("0"));
        let order = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            _ => x.cmp(y),
        };
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    std::cmp::Ordering::Equal
}

fn avatar_key(avatar: &PalAvatar, image: Option<&[u8]>) -> String {
    match (avatar, image) {
        (PalAvatar::Image { .. }, Some(bytes)) => format!("image:{}", sha256_hex(bytes)),
        (PalAvatar::Image { .. }, None) => "image:".to_string(),
        (other, _) => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn text_hash(text: &str) -> String {
    sha256_hex(text.trim().as_bytes())
}

fn routine_hash(routine: &PalPackageRoutine) -> String {
    let PalPackageRoutine { name, prompt, timing, time_zone, .. } = routine;
    sha256_hex(serde_json::json!({ "name": name, "prompt": prompt, "timing": timing, "time_zone": time_zone }).to_string().as_bytes())
}

/// The hash of everything a package brings that an update compares against.
fn baseline_of(parsed: &ParsedPackage) -> BTreeMap<String, String> {
    let manifest = &parsed.manifest;
    let mut baseline = BTreeMap::new();
    baseline.insert("name".to_string(), text_hash(&manifest.name));
    baseline.insert("description".to_string(), text_hash(&manifest.description));
    baseline.insert("soul".to_string(), text_hash(&effective_soul(parsed)));
    baseline.insert("system_prompt".to_string(), text_hash(&parsed.system_prompt()));
    let avatar = match parsed.avatar_image() {
        Some((_, bytes)) => avatar_key(&PalAvatar::Image { revision: 0 }, Some(bytes)),
        None => avatar_key(&manifest.avatar.clone().unwrap_or_default(), None),
    };
    baseline.insert("avatar".to_string(), avatar);
    for (path, bytes) in &parsed.files {
        if matches!(file_role(path), Ok(FileRole::Skill(_))) {
            baseline.insert(path.clone(), sha256_hex(bytes));
        }
    }
    for (slug, _, body) in parsed.knowledge() {
        baseline.insert(format!("knowledge/{slug}"), text_hash(&body));
    }
    for routine in &manifest.routines {
        baseline.insert(format!("routine:{}", routine.name.trim()), routine_hash(routine));
    }
    baseline
}

fn effective_soul(parsed: &ParsedPackage) -> String {
    let soul = parsed.soul();
    if soul.trim().is_empty() { prompt::generated_soul(parsed.manifest.name.trim(), parsed.manifest.description.trim()) } else { soul }
}

fn io(error: std::io::Error, what: &Path) -> PalError {
    PalError::Internal(format!("{}: {error}", what.display()))
}

/// Write `bytes` to `path` through a temporary file beside it.
fn write_file(path: &Path, bytes: &[u8]) -> PalResult<()> {
    let parent = path.parent().ok_or_else(|| PalError::Internal(format!("{} has no folder", path.display())))?;
    std::fs::create_dir_all(parent).map_err(|error| io(error, parent))?;
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("file");
    let temp = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::now_v7()));
    std::fs::write(&temp, bytes).map_err(|error| io(error, &temp))?;
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(io(error, path));
    }
    Ok(())
}

/// Every regular file under `dir`, as paths relative to it, without following links.
fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > MAX_PATH_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        if kind.is_dir() {
            walk(&entry.path(), &relative, depth + 1, out);
        } else if kind.is_file() {
            out.push((relative, entry.path()));
        }
    }
}

/// What an install made.
pub(crate) struct Installed {
    pub pal: Pal,
    pub routines: Vec<PalPackageRoutine>,
    pub gaps: Vec<PalTransferGap>,
}

/// What an update did.
pub(crate) struct Updated {
    pub package_version: String,
    pub updated: Vec<String>,
    pub kept: Vec<String>,
    /// Routines the package added since the last version, for the orchestrator to add off.
    pub new_routines: Vec<PalPackageRoutine>,
    pub gaps: Vec<PalTransferGap>,
}

/// A package being assembled, within the content budget.
struct Builder {
    files: Vec<PalPackageFile>,
    integrity: BTreeMap<String, String>,
    bytes: usize,
    gaps: Vec<PalTransferGap>,
}

impl Builder {
    /// Add a file, or record why it stays out.
    fn add(&mut self, kind: PalGapKind, path: &str, bytes: &[u8], binary: bool) -> bool {
        let cap = if binary { PAL_AVATAR_MAX_BYTES } else { PAL_PACKAGE_FILE_MAX_BYTES };
        if bytes.len() > cap {
            self.gaps.push(gap(kind, path, format!("It is {} bytes; a package file may be at most {cap}.", bytes.len())));
            return false;
        }
        if self.bytes + bytes.len() > PAL_PACKAGE_CONTENT_MAX_BYTES {
            self.gaps.push(gap(kind, path, format!("The package reached its {PAL_PACKAGE_CONTENT_MAX_BYTES} byte limit.")));
            return false;
        }
        if self.files.len() >= PAL_PACKAGE_MAX_FILES {
            self.gaps.push(gap(kind, path, format!("The package reached its {PAL_PACKAGE_MAX_FILES} file limit.")));
            return false;
        }
        let (encoding, content) = if binary {
            (PalPackageEncoding::Base64, base64::engine::general_purpose::STANDARD.encode(bytes))
        } else {
            match std::str::from_utf8(bytes) {
                Ok(text) => (PalPackageEncoding::Utf8, text.to_string()),
                Err(_) => {
                    self.gaps.push(gap(kind, path, "It is not a text file."));
                    return false;
                }
            }
        };
        self.bytes += bytes.len();
        self.integrity.insert(path.to_string(), sha256_hex(bytes));
        self.files.push(PalPackageFile { path: path.to_string(), encoding, content });
        true
    }
}

impl PalService {
    fn origin_path(&self, id: PalId) -> PathBuf {
        self.home(id).join(ORIGIN_FILE)
    }

    /// The package a Pal was installed from, when it was.
    pub(crate) fn package_origin(&self, id: PalId) -> Option<PalPackageOrigin> {
        let text = std::fs::read_to_string(self.origin_path(id)).ok()?;
        match serde_json::from_str(&text) {
            Ok(origin) => Some(origin),
            Err(error) => {
                tracing::warn!(pal_id = %id, %error, "could not read the Pal's package origin");
                None
            }
        }
    }

    fn write_origin(&self, id: PalId, origin: &PalPackageOrigin) -> PalResult<()> {
        write_file(&self.origin_path(id), format!("{}\n", serde_json::to_string_pretty(origin)?).as_bytes())
    }

    /// The Pal on this computer installed from `package_id`, if any.
    pub(crate) fn installed_from(&self, package_id: &str) -> PalResult<Option<PalPackageInstalled>> {
        let rows = self.with_db(|db| db.list())?;
        Ok(rows.into_iter().find_map(|row| {
            let origin = self.package_origin(row.id)?;
            (origin.package_id == package_id).then(|| PalPackageInstalled {
                pal_id: row.id,
                name: row.profile.name.clone(),
                package_version: origin.package_version,
            })
        }))
    }

    /// `pals.packages.inspect`: what a package holds, without installing it.
    pub(crate) fn inspect_package(&self, text: &str) -> PalResult<PalPackageSummary> {
        let parsed = parse_package_text(text, PackageUse::Package)?;
        let installed = self.installed_from(&parsed.manifest.package_id)?;
        Ok(summarize(&parsed, installed))
    }

    /// A free name for a new Pal: `name`, else `name 2`, `name 3`, ...
    fn free_name(&self, wanted: &str) -> PalResult<String> {
        let base: String = wanted.trim().chars().take(PAL_NAME_MAX_CHARS - 4).collect();
        let mut name = wanted.trim().to_string();
        let mut n = 2;
        while !self.unique_name(&name, None)? {
            name = format!("{base} {n}");
            n += 1;
        }
        Ok(name)
    }

    /// Package a Pal. `routines` are its routines as the orchestrator read them; a package's are
    /// switched off. Folder edits are brought in first, so the package has what the user sees.
    pub(crate) fn build_package(
        &self,
        id: PalId,
        include_memory: bool,
        include_user_context: bool,
        routines: Vec<PalPackageRoutine>,
        usage: PackageUse,
    ) -> PalResult<(PalPackage, Vec<PalTransferGap>)> {
        let row = self.with_db(|db| db.get(id))?;
        let row = self.sync_folder(&row);
        let home = self.home(id);
        let profile = &row.profile;
        let mut builder = Builder { files: Vec::new(), integrity: BTreeMap::new(), bytes: 0, gaps: Vec::new() };
        builder.add(PalGapKind::Profile, SOUL_PATH, profile.soul.as_bytes(), false);
        if !profile.system_prompt.trim().is_empty() {
            builder.add(PalGapKind::Profile, SYSTEM_PROMPT_PATH, profile.system_prompt.as_bytes(), false);
        }
        if include_user_context && !profile.user_context.trim().is_empty() {
            builder.add(PalGapKind::UserContext, USER_PATH, profile.user_context.as_bytes(), false);
        }
        let avatar = match &profile.avatar {
            PalAvatar::Image { .. } => {
                match folder::read_avatar(&home) {
                    Ok((mime, bytes)) => {
                        let ext = match mime.as_str() {
                            "image/jpeg" => "jpg",
                            "image/webp" => "webp",
                            _ => "png",
                        };
                        builder.add(PalGapKind::Avatar, &format!("avatar.{ext}"), &bytes, true);
                    }
                    Err(error) => builder.gaps.push(gap(PalGapKind::Avatar, "avatar", format!("The image could not be read: {error}."))),
                }
                None
            }
            other => Some(other.clone()),
        };
        // The Pal's own skills, whole folders only.
        let skills_dir = home.join("skills");
        if let Ok(entries) = std::fs::read_dir(&skills_dir) {
            let mut slugs: Vec<String> = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| !name.starts_with('.'))
                .collect();
            slugs.sort();
            for slug in slugs {
                let item = format!("skills/{slug}");
                if !valid_slug(&slug, 64, false) {
                    builder.gaps.push(gap(PalGapKind::Skill, item, "Its folder name must be lowercase letters, digits and dashes."));
                    continue;
                }
                let mut skill_files = Vec::new();
                walk(&skills_dir.join(&slug), "", 2, &mut skill_files);
                if !skill_files.iter().any(|(relative, _)| relative == "SKILL.md") {
                    builder.gaps.push(gap(PalGapKind::Skill, item, "It has no SKILL.md."));
                    continue;
                }
                let mut read = Vec::new();
                let mut problem = None;
                for (relative, path) in skill_files {
                    match std::fs::read(&path) {
                        Ok(bytes) if bytes.len() > PAL_PACKAGE_FILE_MAX_BYTES => {
                            problem = Some(format!("{relative} is larger than {PAL_PACKAGE_FILE_MAX_BYTES} bytes."));
                            break;
                        }
                        Ok(bytes) if std::str::from_utf8(&bytes).is_err() => {
                            problem = Some(format!("{relative} is not a text file."));
                            break;
                        }
                        Ok(bytes) => read.push((format!("{item}/{relative}"), bytes)),
                        Err(error) => {
                            problem = Some(format!("{relative} could not be read: {error}."));
                            break;
                        }
                    }
                }
                let total: usize = read.iter().map(|(_, bytes)| bytes.len()).sum();
                if problem.is_none() && builder.bytes + total > PAL_PACKAGE_CONTENT_MAX_BYTES {
                    problem = Some(format!("The package reached its {PAL_PACKAGE_CONTENT_MAX_BYTES} byte limit."));
                }
                if let Some(reason) = problem {
                    builder.gaps.push(gap(PalGapKind::Skill, item, reason));
                    continue;
                }
                for (path, bytes) in read {
                    builder.add(PalGapKind::Skill, &path, &bytes, false);
                }
            }
        }
        if include_memory {
            let dir = self.inner.memory.scope_dir(MemoryScope::Pal { pal_id: id });
            let mut entries: Vec<(String, PathBuf)> = std::fs::read_dir(&dir)
                .map(|entries| {
                    entries
                        .flatten()
                        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
                        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path()))
                        .filter(|(name, _)| name.ends_with(".md") && name != "USER.md" && !name.starts_with('.'))
                        .collect()
                })
                .unwrap_or_default();
            entries.sort();
            for (name, path) in entries {
                let item = format!("memories/{name}");
                let text = match std::fs::read_to_string(&path) {
                    Ok(text) => text,
                    Err(error) => {
                        builder.gaps.push(gap(PalGapKind::Memory, item, format!("It could not be read: {error}.")));
                        continue;
                    }
                };
                match MemoryEngine::check_entry_file(&name, &text) {
                    Ok(_) => {
                        builder.add(PalGapKind::Memory, &item, text.as_bytes(), false);
                    }
                    Err(error) => builder.gaps.push(gap(PalGapKind::Memory, item, format!("It was left out: {error}."))),
                }
            }
        }
        let mut kept_routines = Vec::new();
        for mut routine in routines {
            if kept_routines.len() >= PAL_PACKAGE_MAX_ROUTINES {
                builder.gaps.push(gap(
                    PalGapKind::Routine,
                    routine.name,
                    format!("A package brings at most {PAL_PACKAGE_MAX_ROUTINES} routines."),
                ));
                continue;
            }
            if usage == PackageUse::Package {
                routine.enabled = false;
            }
            kept_routines.push(routine);
        }
        let origin = self.package_origin(id);
        let Builder { files, integrity, gaps, .. } = builder;
        let package = PalPackage {
            format: PAL_PACKAGE_FORMAT.to_string(),
            format_version: PAL_PACKAGE_FORMAT_VERSION,
            package_id: origin.as_ref().map(|origin| origin.package_id.clone()).unwrap_or_else(|| slug_of(&profile.name)),
            package_version: origin.as_ref().map(|origin| origin.package_version.clone()).unwrap_or_else(|| "1.0.0".to_string()),
            name: profile.name.clone(),
            description: profile.description.clone(),
            avatar,
            hue: profile.hue,
            capabilities: PalPackageCapabilities {
                memory: profile.capabilities.memory,
                tasks: profile.capabilities.tasks,
                automations: profile.capabilities.automations,
                own_skills: profile.capabilities.own_skills,
                browser: profile.capabilities.browser,
            },
            welcome: None,
            routines: kept_routines,
            files,
            integrity,
            created_at: Some(Utc::now()),
        };
        Ok((package, gaps))
    }

    /// Make a new Pal from a checked package. `origin` is the package origin a move carries;
    /// an install records the package itself. A failure removes the half-made Pal.
    pub(crate) fn install_parsed(
        &self,
        parsed: &ParsedPackage,
        usage: PackageUse,
        origin: Option<PalPackageOrigin>,
    ) -> PalResult<Installed> {
        let manifest = &parsed.manifest;
        let mut gaps = Vec::new();
        let name = self.free_name(&manifest.name)?;
        if name != manifest.name.trim() {
            gaps.push(gap(
                PalGapKind::Profile,
                "name",
                format!("A Pal named {} is already here, so this one is {name}.", manifest.name.trim()),
            ));
        }
        let caps = &manifest.capabilities;
        let profile = PalProfile {
            name,
            description: manifest.description.trim().to_string(),
            avatar: manifest.avatar.clone().unwrap_or_default(),
            hue: manifest.hue,
            soul: effective_soul(parsed),
            user_context: parsed.user_context().unwrap_or_default(),
            system_prompt: parsed.system_prompt(),
            // Never more than a new Pal starts with; the model is this computer's default.
            capabilities: PalCapabilities {
                memory: caps.memory,
                tasks: caps.tasks,
                automations: caps.automations,
                own_skills: caps.own_skills,
                browser: caps.browser,
                model: Default::default(),
            },
        };
        let pal = self.insert(profile, false, PalVersionSource::Create)?;
        match self.fill_installed(pal.id, parsed, usage, origin, &mut gaps) {
            Ok(()) => {}
            Err(error) => {
                if let Err(cleanup) = self.forget(pal.id) {
                    tracing::warn!(pal_id = %pal.id, error = %cleanup, "could not remove a half-installed Pal");
                }
                return Err(error);
            }
        }
        let kind = if usage == PackageUse::Package { "package_installed" } else { "arrived" };
        self.record_event(pal.id, kind, Some(&format!("{} {}", manifest.package_id, manifest.package_version)));
        Ok(Installed { pal: self.get(pal.id)?, routines: manifest.routines.clone(), gaps })
    }

    fn fill_installed(
        &self,
        id: PalId,
        parsed: &ParsedPackage,
        usage: PackageUse,
        origin: Option<PalPackageOrigin>,
        gaps: &mut Vec<PalTransferGap>,
    ) -> PalResult<()> {
        let home = self.home(id);
        for (slug, files) in parsed.skills() {
            for (inner, bytes) in files {
                write_file(&home.join("skills").join(&slug).join(&inner), bytes)?;
            }
        }
        let scope = MemoryScope::Pal { pal_id: id };
        for (name, text) in parsed.memories() {
            if let Err(error) = self.inner.memory.import_entry(scope, &name, &text) {
                gaps.push(gap(PalGapKind::Memory, format!("memories/{name}"), format!("It was not saved: {error}.")));
            }
        }
        for (slug, title, body) in parsed.knowledge() {
            if let Err(error) = self.inner.memory.import_reference(scope, &slug, &title, &body) {
                gaps.push(gap(PalGapKind::Knowledge, format!("knowledge/{slug}.md"), format!("It was not saved: {error}.")));
            }
        }
        if let Some((mime, bytes)) = parsed.avatar_image() {
            self.apply_avatar_image(id, mime, bytes)?;
        }
        let origin = match (usage, origin) {
            (_, Some(origin)) => Some(origin),
            (PackageUse::Package, None) => {
                let now = Utc::now();
                Some(PalPackageOrigin {
                    package_id: parsed.manifest.package_id.clone(),
                    package_version: parsed.manifest.package_version.clone(),
                    installed_at: now,
                    updated_at: now,
                    baseline: baseline_of(parsed),
                })
            }
            (PackageUse::Transfer, None) => None,
        };
        if let Some(origin) = origin {
            self.write_origin(id, &origin)?;
        }
        Ok(())
    }

    fn apply_avatar_image(&self, id: PalId, mime: &str, bytes: &[u8]) -> PalResult<()> {
        folder::write_avatar(&self.home(id), mime, bytes)?;
        let revision = self.with_db(|db| db.bump_avatar(id))?;
        let row = self.with_db(|db| db.get(id))?;
        let mut next = row.profile.clone();
        next.avatar = PalAvatar::Image { revision };
        self.commit_version(id, Some(row.version), next, PalVersionSource::Edit)?;
        Ok(())
    }

    /// Bring a newer version of the package `id` came from. The user's changes win.
    pub(crate) fn update_parsed(&self, id: PalId, parsed: &ParsedPackage) -> PalResult<Updated> {
        let manifest = &parsed.manifest;
        let row = self.with_db(|db| db.get(id))?;
        let Some(origin) = self.package_origin(id) else {
            return Err(invalid(format!("{} was not installed from a package.", row.profile.name.trim())));
        };
        if origin.package_id != manifest.package_id {
            return Err(invalid(format!(
                "This package is {}, not {}, which {} came from.",
                manifest.package_id,
                origin.package_id,
                row.profile.name.trim()
            )));
        }
        match compare_versions(&manifest.package_version, &origin.package_version) {
            std::cmp::Ordering::Equal => {
                return Err(PalError::Conflict(format!("{} already has version {}.", row.profile.name.trim(), origin.package_version)));
            }
            std::cmp::Ordering::Less => {
                return Err(PalError::Conflict(format!(
                    "This package is version {}, older than {} on {}.",
                    manifest.package_version,
                    origin.package_version,
                    row.profile.name.trim()
                )));
            }
            std::cmp::Ordering::Greater => {}
        }
        let row = self.sync_folder(&row);
        let home = self.home(id);
        let base = |key: &str| origin.baseline.get(key).cloned();
        let (mut updated, mut kept, mut gaps) = (Vec::new(), Vec::new(), Vec::new());
        let mut next = row.profile.clone();
        let new_soul = effective_soul(parsed);
        let new_system_prompt = parsed.system_prompt();
        let fields: [(&str, &mut String, String); 4] = [
            ("name", &mut next.name, manifest.name.trim().to_string()),
            ("description", &mut next.description, manifest.description.trim().to_string()),
            ("soul", &mut next.soul, new_soul),
            ("system_prompt", &mut next.system_prompt, new_system_prompt),
        ];
        for (key, current, wanted) in fields {
            if current.trim() == wanted.trim() {
                continue;
            }
            if base(key).as_deref() == Some(text_hash(current).as_str()) {
                *current = wanted;
                updated.push(key.to_string());
            } else {
                kept.push(key.to_string());
            }
        }
        if next.name.trim() != row.profile.name.trim() && !self.unique_name(&next.name, Some(id))? {
            gaps.push(gap(PalGapKind::Profile, "name", format!("A Pal named {} is already here, so the name stays.", next.name.trim())));
            next.name = row.profile.name.clone();
            updated.retain(|key| key != "name");
        }
        // The avatar: replaced only while it is still the one the package brought.
        let current_image = match &row.profile.avatar {
            PalAvatar::Image { .. } => folder::read_avatar(&home).ok().map(|(_, bytes)| bytes),
            _ => None,
        };
        let current_avatar = avatar_key(&row.profile.avatar, current_image.as_deref());
        let wanted_avatar = match parsed.avatar_image() {
            Some((_, bytes)) => avatar_key(&PalAvatar::Image { revision: 0 }, Some(bytes)),
            None => avatar_key(&manifest.avatar.clone().unwrap_or_default(), None),
        };
        let mut new_image = None;
        if current_avatar != wanted_avatar {
            if base("avatar").as_deref() == Some(current_avatar.as_str()) {
                match parsed.avatar_image() {
                    Some((mime, bytes)) => new_image = Some((mime, bytes)),
                    None => next.avatar = manifest.avatar.clone().unwrap_or_default(),
                }
                updated.push("avatar".to_string());
            } else {
                kept.push("avatar".to_string());
            }
        }
        check_profile(&next)?;
        if next != row.profile {
            self.commit_version(id, Some(row.version), next, PalVersionSource::Edit)?;
        }
        if let Some((mime, bytes)) = new_image {
            self.apply_avatar_image(id, mime, bytes)?;
        }
        // Skill files: written when new or untouched since the last version, removed when the
        // package dropped them and they are untouched; a file the user changed or removed stays so.
        let mut wanted_skill_files = BTreeSet::new();
        for (slug, files) in parsed.skills() {
            for (inner, bytes) in files {
                let key = format!("skills/{slug}/{inner}");
                wanted_skill_files.insert(key.clone());
                let path = home.join("skills").join(&slug).join(&inner);
                let on_disk = std::fs::read(&path).ok().map(|bytes| sha256_hex(&bytes));
                let wanted = sha256_hex(bytes);
                match (on_disk, base(&key)) {
                    (Some(disk), _) if disk == wanted => {}
                    (Some(disk), Some(previous)) if disk == previous => {
                        write_file(&path, bytes)?;
                        updated.push(key);
                    }
                    (Some(_), _) => kept.push(key),
                    (None, Some(_)) => kept.push(key),
                    (None, None) => {
                        write_file(&path, bytes)?;
                        updated.push(key);
                    }
                }
            }
        }
        for (key, previous) in &origin.baseline {
            if !key.starts_with("skills/") || wanted_skill_files.contains(key) {
                continue;
            }
            let path = home.join(key);
            match std::fs::read(&path) {
                Ok(bytes) if sha256_hex(&bytes) == *previous => {
                    std::fs::remove_file(&path).map_err(|error| io(error, &path))?;
                    updated.push(key.clone());
                }
                Ok(_) => kept.push(key.clone()),
                Err(_) => {}
            }
        }
        // Knowledge documents, as `reference_<slug>` memory entries, by the same rule.
        let scope = MemoryScope::Pal { pal_id: id };
        for (slug, title, body) in parsed.knowledge() {
            let key = format!("knowledge/{slug}");
            let current = self.inner.memory.read(scope, &format!("reference_{slug}")).ok().map(|entry| text_hash(&entry.body));
            let wanted = text_hash(&body);
            let write = match (current, base(&key)) {
                (Some(current), _) if current == wanted => false,
                (Some(current), Some(previous)) if current == previous => true,
                (Some(_), _) | (None, Some(_)) => {
                    kept.push(key.clone());
                    false
                }
                (None, None) => true,
            };
            if write {
                match self.inner.memory.import_reference(scope, &slug, &title, &body) {
                    Ok(_) => updated.push(key),
                    Err(error) => gaps.push(gap(PalGapKind::Knowledge, format!("{key}.md"), format!("It was not saved: {error}."))),
                }
            }
        }
        // Routines the earlier versions did not bring; the user's own choices stay as they are.
        let new_routines =
            manifest.routines.iter().filter(|routine| base(&format!("routine:{}", routine.name.trim())).is_none()).cloned().collect();
        self.write_origin(
            id,
            &PalPackageOrigin {
                package_id: origin.package_id.clone(),
                package_version: manifest.package_version.clone(),
                installed_at: origin.installed_at,
                updated_at: Utc::now(),
                baseline: baseline_of(parsed),
            },
        )?;
        self.record_event(id, "package_updated", Some(&format!("{} {}", manifest.package_id, manifest.package_version)));
        self.publish(Some(id), false);
        Ok(Updated { package_version: manifest.package_version.clone(), updated, kept, new_routines, gaps })
    }

    // ---- moves ----

    /// A value this computer keeps about moves (`pal_transfer:<id>`, `pal_adopted:<source>`).
    pub(crate) fn transfer_meta(&self, key: &str) -> PalResult<Option<String>> {
        self.with_db(|db| db.meta(key))
    }

    pub(crate) fn set_transfer_meta(&self, key: &str, value: &str) -> PalResult<()> {
        self.with_db(|db| db.set_meta(key, value))
    }
}

#[cfg(test)]
#[path = "package_tests.rs"]
mod tests;
