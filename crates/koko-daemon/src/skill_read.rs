//! `skills.read`: what a skill's page shows. A path opens only when it names a skill Koko lists (`skills.list` for the
//! project and agent, or the user skill folders), compared after both sides are canonical, so a link or another spelling
//! of the same file finds its row and nothing else does. Every file is read inside that skill's folder
//! (`files::read_file`), and a skill that is one file of a shared folder (not a `SKILL.md`) shows that file alone.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use koko_protocol::SkillInfo;
use koko_protocol::methods::{SkillFileEntry, SkillsReadResult};

const SKILL_FILE: &str = "SKILL.md";
/// Files listed for a page; a skill that holds more says so.
const MAX_FILES: usize = 300;
/// Folders below the skill's own that are listed.
const MAX_DEPTH: usize = 4;
/// The largest read a page asks for.
const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;

/// How long a project's listing answers a page: reading another file of the same skill does not run the agent's
/// discovery again.
const LISTING_TTL: Duration = Duration::from_secs(30);
const LISTINGS_KEPT: usize = 16;

type Listings = Mutex<HashMap<String, (Instant, Vec<SkillInfo>)>>;
fn listings() -> &'static Listings {
    static LISTINGS: OnceLock<Listings> = OnceLock::new();
    LISTINGS.get_or_init(Default::default)
}

/// A listing read in the last [`LISTING_TTL`] under `key`.
pub(crate) fn cached_listing(key: &str) -> Option<Vec<SkillInfo>> {
    let kept = listings().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    kept.get(key).filter(|(at, _)| at.elapsed() < LISTING_TTL).map(|(_, skills)| skills.clone())
}

pub(crate) fn keep_listing(key: String, skills: &[SkillInfo]) {
    let mut kept = listings().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    kept.retain(|_, (at, _)| at.elapsed() < LISTING_TTL);
    if kept.len() >= LISTINGS_KEPT
        && let Some(oldest) = kept.iter().min_by_key(|(_, (at, _))| *at).map(|(key, _)| key.clone())
    {
        kept.remove(&oldest);
    }
    kept.insert(key, (Instant::now(), skills.to_vec()));
}

fn is_skill_file(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.eq_ignore_ascii_case(SKILL_FILE))
}

/// The file a path names: itself, or the `SKILL.md` in it when it is a folder.
fn named_file(path: &Path) -> PathBuf {
    if path.is_dir() { path.join(SKILL_FILE) } else { path.to_path_buf() }
}

/// The listed skill `requested` names, and its file, canonical. Blocking.
pub(crate) fn find(skills: &[SkillInfo], requested: &str) -> Option<(SkillInfo, PathBuf)> {
    let requested = Path::new(requested);
    if !requested.is_absolute() {
        return None;
    }
    let wanted = std::fs::canonicalize(named_file(requested)).ok().filter(|path| path.is_file())?;
    skills.iter().find_map(|skill| {
        let listed = Path::new(&skill.path);
        if !listed.is_absolute() {
            return None;
        }
        let canonical = std::fs::canonicalize(named_file(listed)).ok()?;
        (canonical == wanted).then(|| (skill.clone(), canonical))
    })
}

/// A file a page may ask for: relative, inside the folder, with no `..`.
fn checked_file(file: &str) -> Result<String> {
    let file = file.trim().replace('\\', "/");
    let path = Path::new(&file);
    if file.is_empty() || path.is_absolute() || path.components().any(|part| !matches!(part, Component::Normal(_))) {
        bail!("That file isn't part of this skill.");
    }
    Ok(file)
}

/// The page for `skill`, whose file is `skill_file` (canonical): `file` (default its own file) and the folder's files.
pub(crate) async fn read(skill: SkillInfo, skill_file: &Path, file: Option<&str>, max_bytes: u64) -> Result<SkillsReadResult> {
    let folder = skill_file.parent().map(Path::to_path_buf).unwrap_or_default();
    let own = skill_file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| SKILL_FILE.into());
    // A skill that is not a `SKILL.md` (a command file among others) is only that file: its folder is not the skill's.
    let whole_folder = is_skill_file(skill_file);
    let file = match file {
        Some(file) => checked_file(file)?,
        None => own.clone(),
    };
    if !whole_folder && file != own {
        bail!("That file isn't part of this skill.");
    }
    let read = crate::files::read_file(&folder, &file, max_bytes.min(MAX_READ_BYTES), None).await?;
    let (files, files_truncated) = if whole_folder {
        let root = folder.clone();
        tokio::task::spawn_blocking(move || list_files(&root)).await?
    } else {
        let size = std::fs::metadata(skill_file).map(|meta| meta.len()).unwrap_or(read.size);
        (vec![SkillFileEntry { path: own, size }], false)
    };
    Ok(SkillsReadResult { skill, folder: folder.to_string_lossy().into_owned(), file, read, files, files_truncated })
}

/// The folder's files, `SKILL.md` first, then by path. Hidden entries, `node_modules` and linked folders are left out.
pub(crate) fn list_files(folder: &Path) -> (Vec<SkillFileEntry>, bool) {
    let mut files = Vec::new();
    let mut truncated = false;
    walk(folder, folder, 0, &mut files, &mut truncated);
    files.sort_by_key(|entry| (!entry.path.eq_ignore_ascii_case(SKILL_FILE), entry.path.contains('/'), entry.path.to_lowercase()));
    (files, truncated)
}

fn walk(root: &Path, dir: &Path, depth: usize, files: &mut Vec<SkillFileEntry>, truncated: &mut bool) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        // `file_type` does not follow links: a linked folder is not walked into.
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            if depth + 1 < MAX_DEPTH && name != "node_modules" {
                walk(root, &path, depth + 1, files, truncated);
            }
        } else {
            let Ok(meta) = std::fs::metadata(&path) else { continue };
            if !meta.is_file() {
                continue;
            }
            if files.len() >= MAX_FILES {
                *truncated = true;
            } else if let Ok(relative) = path.strip_prefix(root) {
                let relative = relative.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
                files.push(SkillFileEntry { path: relative, size: meta.len() });
            }
        }
        if *truncated {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::SkillScope;

    fn skill(name: &str, path: &Path) -> SkillInfo {
        SkillInfo {
            name: name.into(),
            display_name: None,
            description: None,
            path: path.to_string_lossy().into_owned(),
            scope: SkillScope::User,
            enabled: true,
            home: None,
            plugin: None,
        }
    }

    /// A scratch folder removed when the test ends.
    struct Scratch(PathBuf);
    impl Scratch {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn fixture() -> (Scratch, PathBuf) {
        let root = Scratch(std::env::temp_dir().join(format!("koko-skill-read-{}", uuid::Uuid::now_v7())));
        let folder = root.path().join("skills/review");
        std::fs::create_dir_all(folder.join("references/deep")).unwrap();
        std::fs::create_dir_all(folder.join(".git")).unwrap();
        std::fs::create_dir_all(folder.join("node_modules/x")).unwrap();
        std::fs::write(folder.join("SKILL.md"), "---\nname: review\n---\nBody").unwrap();
        std::fs::write(folder.join("checklist.md"), "- one").unwrap();
        std::fs::write(folder.join("references/api.md"), "api").unwrap();
        std::fs::write(folder.join("references/deep/notes.md"), "notes").unwrap();
        std::fs::write(folder.join(".git/HEAD"), "ref").unwrap();
        std::fs::write(folder.join("node_modules/x/index.js"), "x").unwrap();
        std::fs::write(root.path().join("secret.txt"), "secret").unwrap();
        (root, folder)
    }

    #[test]
    fn only_a_listed_skill_is_found_however_its_path_is_spelled() {
        let (root, folder) = fixture();
        let skills = [skill("review", &folder.join("SKILL.md"))];
        let by_file = find(&skills, &folder.join("SKILL.md").to_string_lossy()).unwrap();
        assert_eq!(by_file.0.name, "review");
        // The folder, and a spelling through `..`, name the same file.
        assert!(find(&skills, &folder.to_string_lossy()).is_some());
        assert!(find(&skills, &folder.join("references/../SKILL.md").to_string_lossy()).is_some());
        // Anything else is not a skill: another file, a file the listing does not hold, a relative path.
        assert!(find(&skills, &root.path().join("secret.txt").to_string_lossy()).is_none());
        assert!(find(&skills, &folder.join("checklist.md").to_string_lossy()).is_none());
        assert!(find(&skills, "skills/review/SKILL.md").is_none());
        assert!(find(&[], &folder.join("SKILL.md").to_string_lossy()).is_none());
    }

    #[test]
    fn files_list_skill_md_first_and_skip_hidden_and_dependencies() {
        let (_root, folder) = fixture();
        let (files, truncated) = list_files(&folder);
        let paths: Vec<_> = files.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(paths, ["SKILL.md", "checklist.md", "references/api.md", "references/deep/notes.md"]);
        assert!(!truncated);
    }

    #[tokio::test]
    async fn reads_stay_inside_the_skill_folder() {
        let (_root, folder) = fixture();
        let file = std::fs::canonicalize(folder.join("SKILL.md")).unwrap();
        let page = read(skill("review", &file), &file, None, 1024).await.unwrap();
        assert_eq!(page.file, "SKILL.md");
        assert!(page.read.content.contains("Body"));
        let reference = read(skill("review", &file), &file, Some("references/api.md"), 1024).await.unwrap();
        assert_eq!(reference.read.content, "api");
        for outside in ["../../secret.txt", "/etc/passwd", "", "references/../../../secret.txt"] {
            assert!(read(skill("review", &file), &file, Some(outside), 1024).await.is_err(), "{outside}");
        }
    }

    #[tokio::test]
    async fn a_single_file_skill_shows_only_its_file() {
        let (root, _folder) = fixture();
        let commands = root.path().join("commands");
        std::fs::create_dir_all(&commands).unwrap();
        std::fs::write(commands.join("deploy.md"), "deploy").unwrap();
        std::fs::write(commands.join("other.md"), "other").unwrap();
        let file = std::fs::canonicalize(commands.join("deploy.md")).unwrap();
        let page = read(skill("deploy", &file), &file, None, 1024).await.unwrap();
        assert_eq!(page.files.iter().map(|entry| entry.path.as_str()).collect::<Vec<_>>(), ["deploy.md"]);
        assert!(read(skill("deploy", &file), &file, Some("other.md"), 1024).await.is_err());
    }
}
