// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! A Pal's folder on its home machine, `<data dir>/pals/<id>/` (the upstream `botProfileFolder.ts`):
//!
//! - `SOUL.md`: identity. `memories/USER.md`: what the Pal knows about the user.
//! - `system_prompt.md`: optional advanced instructions.
//! - `config.json`: name, description and capability switches, for reading (the database
//!   is the source of truth; model settings are never written here).
//! - `memories/`: memory entries (see `pal_memory`). `skills/`: the Pal's own skills.
//! - `avatar.<ext>`: an uploaded portrait.
//!
//! Writes are atomic (temp file, then rename) and capped. The user may edit `SOUL.md`,
//! `memories/USER.md` and `system_prompt.md` by hand; [`read_overrides`] reads them back.

use std::path::{Path, PathBuf};

use koko_protocol::{PAL_SOUL_MAX_CHARS, PAL_SYSTEM_PROMPT_MAX_CHARS, PAL_USER_CONTEXT_MAX_CHARS, PalId, PalProfile};
use serde_json::json;

use super::PalError;
use super::prompt::OwnSkill;

/// Largest file read back from the folder, in bytes (upstream: 64 KiB).
const MAX_FILE_BYTES: u64 = 64 * 1024;
const MAX_SKILLS: usize = 64;

pub(crate) const SOUL_FILE: &str = "SOUL.md";
pub(crate) const USER_FILE: &str = "memories/USER.md";
pub(crate) const SYSTEM_PROMPT_FILE: &str = "system_prompt.md";
const CONFIG_FILE: &str = "config.json";
const AVATAR_STEM: &str = "avatar";

pub(crate) fn pals_root(data_dir: &Path) -> PathBuf {
    data_dir.join("pals")
}

pub(crate) fn home(data_dir: &Path, id: PalId) -> PathBuf {
    pals_root(data_dir).join(id.to_string())
}

fn io(error: std::io::Error, what: &Path) -> PalError {
    PalError::Internal(format!("{}: {error}", what.display()))
}

/// Write `contents` to `path` through a temporary file in the same folder.
fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), PalError> {
    let parent = path.parent().ok_or_else(|| PalError::Internal(format!("{} has no folder", path.display())))?;
    std::fs::create_dir_all(parent).map_err(|error| io(error, parent))?;
    let temp = parent.join(format!(".{}.tmp-{}", path.file_name().and_then(|name| name.to_str()).unwrap_or("file"), uuid::Uuid::now_v7()));
    std::fs::write(&temp, contents).map_err(|error| io(error, &temp))?;
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(io(error, path));
    }
    Ok(())
}

/// Write the folder from `profile`: create the layout on first use, then refresh the
/// identity files and `config.json`. An empty system prompt removes its file.
pub(crate) fn write_profile(home: &Path, profile: &PalProfile) -> Result<(), PalError> {
    for dir in ["memories", "skills"] {
        let dir = home.join(dir);
        std::fs::create_dir_all(&dir).map_err(|error| io(error, &dir))?;
    }
    write_atomic(&home.join(SOUL_FILE), profile.soul.as_bytes())?;
    write_atomic(&home.join(USER_FILE), profile.user_context.as_bytes())?;
    let system_prompt = home.join(SYSTEM_PROMPT_FILE);
    if profile.system_prompt.trim().is_empty() {
        match std::fs::remove_file(&system_prompt) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(io(error, &system_prompt)),
        }
    } else {
        write_atomic(&system_prompt, profile.system_prompt.as_bytes())?;
    }
    let caps = &profile.capabilities;
    let config = json!({
        "name": profile.name,
        "description": profile.description,
        "memory": caps.memory,
        "tasks": caps.tasks,
        "automations": caps.automations,
        "ownSkills": caps.own_skills,
        "browser": caps.browser,
    });
    write_atomic(&home.join(CONFIG_FILE), format!("{}\n", serde_json::to_string_pretty(&config)?).as_bytes())
}

/// Read one hand-editable file. `None` when it is missing; an error when it is too long.
pub(crate) fn read_text(home: &Path, file: &str, max_chars: usize, field: &str) -> Result<Option<String>, PalError> {
    let path = home.join(file);
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io(error, &path)),
    };
    if metadata.len() > MAX_FILE_BYTES {
        return Err(PalError::Invalid(format!("{file} is {} bytes; the limit is {MAX_FILE_BYTES}.", metadata.len())));
    }
    let text = std::fs::read_to_string(&path).map_err(|error| io(error, &path))?;
    let chars = text.chars().count();
    if chars > max_chars {
        return Err(PalError::Invalid(format!("{field} in {file} is {chars} characters; the limit is {max_chars}.")));
    }
    Ok(Some(text))
}

/// The hand-editable files as they are on disk now, applied to `profile`. Returns the
/// profile unchanged when no file differs. A missing file keeps the stored value (an
/// empty soul folder is seeded from the store on the next write).
pub(crate) fn read_overrides(home: &Path, profile: &PalProfile) -> Result<PalProfile, PalError> {
    let mut next = profile.clone();
    if let Some(soul) = read_text(home, SOUL_FILE, PAL_SOUL_MAX_CHARS, "The soul")?
        && !soul.trim().is_empty()
        && soul.trim() != profile.soul.trim()
    {
        next.soul = soul;
    }
    if let Some(user) = read_text(home, USER_FILE, PAL_USER_CONTEXT_MAX_CHARS, "What the Pal knows about you")?
        && user.trim() != profile.user_context.trim()
    {
        next.user_context = user;
    }
    match read_text(home, SYSTEM_PROMPT_FILE, PAL_SYSTEM_PROMPT_MAX_CHARS, "The system prompt")? {
        Some(text) if text.trim() != profile.system_prompt.trim() => next.system_prompt = text,
        None if !profile.system_prompt.trim().is_empty() && home.join(SOUL_FILE).exists() => next.system_prompt = String::new(),
        _ => {}
    }
    Ok(next)
}

fn avatar_ext(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// Replace the avatar image; any earlier one in another format is removed.
pub(crate) fn write_avatar(home: &Path, mime: &str, bytes: &[u8]) -> Result<(), PalError> {
    let ext = avatar_ext(mime).ok_or_else(|| PalError::Invalid("Use a PNG, JPEG or WebP image.".into()))?;
    for other in ["png", "jpg", "webp"] {
        if other != ext {
            let _ = std::fs::remove_file(home.join(format!("{AVATAR_STEM}.{other}")));
        }
    }
    write_atomic(&home.join(format!("{AVATAR_STEM}.{ext}")), bytes)
}

/// The avatar image and its type.
pub(crate) fn read_avatar(home: &Path) -> Result<(String, Vec<u8>), PalError> {
    for (ext, mime) in [("png", "image/png"), ("jpg", "image/jpeg"), ("webp", "image/webp")] {
        let path = home.join(format!("{AVATAR_STEM}.{ext}"));
        match std::fs::read(&path) {
            Ok(bytes) => return Ok((mime.to_owned(), bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(io(error, &path)),
        }
    }
    Err(PalError::NotFound("This Pal has no uploaded avatar.".into()))
}

/// Copy the avatar image from one Pal's folder to another's, when there is one.
pub(crate) fn copy_avatar(from: &Path, to: &Path) -> Result<(), PalError> {
    match read_avatar(from) {
        Ok((mime, bytes)) => write_avatar(to, &mime, &bytes),
        Err(PalError::NotFound(_)) => Ok(()),
        Err(error) => Err(error),
    }
}

/// The Pal's own skills, from `skills/<name>/SKILL.md` front matter.
pub(crate) fn own_skills(home: &Path) -> Vec<OwnSkill> {
    let Ok(entries) = std::fs::read_dir(home.join("skills")) else { return Vec::new() };
    let mut skills = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path().join("SKILL.md");
        let Ok(metadata) = std::fs::metadata(&path) else { continue };
        if metadata.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let folder = entry.file_name().to_string_lossy().into_owned();
        let (mut name, mut description) = (folder, String::new());
        if let Some(front) = text.strip_prefix("---").and_then(|rest| rest.split_once("\n---")).map(|(front, _)| front) {
            for line in front.lines() {
                if let Some(value) = line.strip_prefix("name:") {
                    name = value.trim().trim_matches('"').to_owned();
                } else if let Some(value) = line.strip_prefix("description:") {
                    description = value.trim().trim_matches('"').to_owned();
                }
            }
        }
        skills.push(OwnSkill { name, description });
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills.truncate(MAX_SKILLS);
    skills
}

/// Remove the Pal's folder. Refuses any path outside the Pals root.
pub(crate) fn remove(data_dir: &Path, id: PalId) -> Result<(), PalError> {
    let path = home(data_dir, id);
    if !path.starts_with(pals_root(data_dir)) {
        return Err(PalError::Internal("refusing to remove a folder outside the Pals root".into()));
    }
    match std::fs::remove_dir_all(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io(error, &path)),
    }
}
