//! Disk use of a worktree, and "Clean build output".
//!
//! A folder is removed only when every guard passes: its name is on the project's list, it is a real folder (not a
//! symlink) under the worktree and outside `.git`, git ignores it, git tracks nothing inside it, and no running
//! process of this user has a file in it open, runs from it or works in it. When Koko can't tell which files are
//! open, it removes nothing. Everything kept is reported with the reason.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use koko_protocol::methods::{BuildOutputFolder, CleanSkipReason, CleanSkipped};
#[cfg(target_os = "macos")]
use koko_protocol::process::NoWindow;

/// How deep below the worktree build output is looked for (`packages/app/node_modules` is depth 3).
const MAX_DEPTH: usize = 8;

/// Space a path takes on disk, without following symlinks. A file with several hard links counts once.
pub fn disk_bytes(path: &Path) -> u64 {
    let mut seen = HashSet::new();
    let mut total = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(path) = stack.pop() {
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        total += allocated(&meta, &mut seen);
        if meta.is_dir()
            && let Ok(entries) = std::fs::read_dir(&path)
        {
            stack.extend(entries.flatten().map(|entry| entry.path()));
        }
    }
    total
}

#[cfg(unix)]
fn allocated(meta: &std::fs::Metadata, seen: &mut HashSet<(u64, u64)>) -> u64 {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() > 1 && !meta.is_dir() && !seen.insert((meta.dev(), meta.ino())) {
        return 0;
    }
    meta.blocks() * 512
}

#[cfg(not(unix))]
fn allocated(meta: &std::fs::Metadata, _seen: &mut HashSet<(u64, u64)>) -> u64 {
    meta.len()
}

/// Folders below `root` named in `names`, outermost only: nothing inside a match is looked at.
pub fn candidates(root: &Path, names: &[String]) -> Vec<PathBuf> {
    candidates_excluding(root, names, &[])
}

/// As `candidates`, never entering `excluded` folders below `root` (relative,
/// '/'-separated): a group container's nested member worktrees are checked
/// and cleaned as their own worktrees, never as the container's build output.
pub fn candidates_excluding(root: &Path, names: &[String], excluded: &[String]) -> Vec<PathBuf> {
    let names: HashSet<&str> = names.iter().map(String::as_str).filter(|name| is_folder_name(name)).collect();
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            // Symlinks are never followed or removed: what they point at isn't the worktree's.
            if !kind.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name == ".git" || excluded.iter().any(|folder| relative(root, &entry.path()) == folder.trim_end_matches('/')) {
                continue;
            }
            if names.contains(name.as_ref()) {
                out.push(entry.path());
            } else if depth + 1 < MAX_DEPTH {
                stack.push((entry.path(), depth + 1));
            }
        }
    }
    out.sort();
    out
}

/// A plain folder name: no separators, not `.`, `..` or `.git`.
pub fn is_folder_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && name != ".git" && !name.contains(['/', '\\'])
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

fn git(root: &Path, args: &[&str], input: Option<&[u8]>) -> Option<Vec<u8>> {
    use std::io::Write;
    let mut command = koko_git::git_command_std().ok()?;
    koko_git::scrub_git_env_std(&mut command);
    let mut child = command
        .arg("-C")
        .arg(root)
        .args(args)
        .stdin(if input.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    if let Some(input) = input {
        child.stdin.take()?.write_all(input).ok()?;
    }
    let output = child.wait_with_output().ok()?;
    // check-ignore exits 1 when nothing is ignored, which is an answer too.
    matches!(output.status.code(), Some(0 | 1)).then_some(output.stdout)
}

/// Sort candidates into removable ones and ones git needs: not ignored, or holding tracked files. When git can't
/// answer, nothing is removable.
pub fn git_guards(root: &Path, found: Vec<PathBuf>) -> (Vec<PathBuf>, Vec<CleanSkipped>) {
    if found.is_empty() {
        return (found, Vec::new());
    }
    let rels: Vec<String> = found.iter().map(|path| format!("{}/", relative(root, path))).collect();
    let input: Vec<u8> = rels.iter().flat_map(|rel| rel.bytes().chain([0])).collect();
    let ignored: Option<HashSet<String>> = git(root, &["check-ignore", "-z", "--stdin"], Some(&input)).map(|out| {
        out.split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
            .map(|entry| String::from_utf8_lossy(entry).trim_end_matches('/').to_string())
            .collect()
    });
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(rels.iter().map(String::as_str));
    let tracked: Option<Vec<String>> = git(root, &args, None).map(|out| {
        out.split(|byte| *byte == 0).filter(|entry| !entry.is_empty()).map(|entry| String::from_utf8_lossy(entry).into_owned()).collect()
    });
    let (Some(ignored), Some(tracked)) = (ignored, tracked) else {
        let skipped = found
            .iter()
            .map(|path| CleanSkipped {
                path: relative(root, path),
                reason: CleanSkipReason::Unchecked,
                detail: Some("Git couldn't say which files it ignores.".into()),
            })
            .collect();
        return (Vec::new(), skipped);
    };
    let mut keep = Vec::new();
    let mut skipped = Vec::new();
    for path in found {
        let rel = relative(root, &path);
        let prefix = format!("{rel}/");
        if tracked.iter().any(|file| file.starts_with(&prefix)) {
            skipped.push(CleanSkipped { path: rel, reason: CleanSkipReason::Tracked, detail: None });
        } else if !ignored.contains(&rel) {
            skipped.push(CleanSkipped { path: rel, reason: CleanSkipReason::NotIgnored, detail: None });
        } else {
            keep.push(path);
        }
    }
    (keep, skipped)
}

/// A path a running process uses: an open file, its working folder, its executable or a mapped library.
#[derive(Debug, Clone)]
pub struct OpenPath {
    pub path: PathBuf,
    pub holder: String,
}

/// Every path this user's processes hold, or `None` when the system can't say.
pub fn open_paths() -> Option<Vec<OpenPath>> {
    #[cfg(target_os = "linux")]
    {
        linux_open_paths()
    }
    #[cfg(target_os = "macos")]
    {
        macos_open_paths()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        // Windows refuses to remove a file that is open, and removal reports it.
        Some(Vec::new())
    }
}

#[cfg(target_os = "linux")]
fn linux_open_paths() -> Option<Vec<OpenPath>> {
    // SAFETY: getuid has no arguments and cannot fail.
    let me = unsafe { libc::getuid() };
    let mut out = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else { continue };
        let base = entry.path();
        let owner = std::fs::read_to_string(base.join("status")).ok().and_then(|status| {
            status.lines().find_map(|line| line.strip_prefix("Uid:")).and_then(|ids| ids.split_whitespace().next()?.parse::<u32>().ok())
        });
        if owner != Some(me) {
            continue;
        }
        let name = std::fs::read_to_string(base.join("comm")).map(|name| name.trim().to_string()).unwrap_or_default();
        let holder = format!("{name} ({pid})");
        let mut push = |path: PathBuf| out.push(OpenPath { path, holder: holder.clone() });
        for link in ["cwd", "exe"] {
            if let Ok(path) = std::fs::read_link(base.join(link)) {
                push(path);
            }
        }
        if let Ok(fds) = std::fs::read_dir(base.join("fd")) {
            for fd in fds.flatten() {
                if let Ok(path) = std::fs::read_link(fd.path())
                    && path.is_absolute()
                {
                    push(path);
                }
            }
        }
        if let Ok(maps) = std::fs::read_to_string(base.join("maps")) {
            let mut mapped = HashSet::new();
            for line in maps.lines() {
                if let Some(path) = line.split_whitespace().nth(5).filter(|path| path.starts_with('/'))
                    && mapped.insert(path.to_string())
                {
                    push(PathBuf::from(path));
                }
            }
        }
    }
    Some(out)
}

#[cfg(target_os = "macos")]
fn macos_open_paths() -> Option<Vec<OpenPath>> {
    // SAFETY: getuid has no arguments and cannot fail.
    let me = unsafe { libc::getuid() };
    let output =
        std::process::Command::new("/usr/sbin/lsof").no_window().args(["-nP", "-w", "-u", &me.to_string(), "-Fpcn"]).output().ok()?;
    // lsof exits 1 when some files couldn't be read but still lists the rest.
    if output.stdout.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut out = Vec::new();
    let (mut pid, mut name) = (String::new(), String::new());
    for line in text.lines() {
        match line.split_at_checked(1) {
            Some(("p", rest)) => pid = rest.to_string(),
            Some(("c", rest)) => name = rest.to_string(),
            Some(("n", rest)) if rest.starts_with('/') => {
                out.push(OpenPath { path: PathBuf::from(rest), holder: format!("{name} ({pid})") })
            }
            _ => {}
        }
    }
    Some(out)
}

/// Sort candidates into removable ones and ones a running process uses.
pub fn open_guard(found: Vec<PathBuf>, root: &Path, open: Option<&[OpenPath]>) -> (Vec<PathBuf>, Vec<CleanSkipped>) {
    let Some(open) = open else {
        let skipped = found
            .iter()
            .map(|path| CleanSkipped { path: relative(root, path), reason: CleanSkipReason::Unchecked, detail: None })
            .collect();
        return (Vec::new(), skipped);
    };
    let mut keep = Vec::new();
    let mut skipped = Vec::new();
    for path in found {
        match open.iter().find(|open| open.path.starts_with(&path)) {
            Some(open) => skipped.push(CleanSkipped {
                path: relative(root, &path),
                reason: CleanSkipReason::InUse,
                detail: Some(open.holder.clone()),
            }),
            None => keep.push(path),
        }
    }
    (keep, skipped)
}

/// What one measurement found.
#[derive(Debug, Clone)]
pub struct Measured {
    pub total_bytes: u64,
    pub folders: Vec<BuildOutputFolder>,
}

/// Measure a worktree and the build output cleaning would remove (by name and git; open files are checked when
/// cleaning, since they change by the second).
pub fn measure(root: &Path, names: &[String]) -> Measured {
    let (removable, _) = git_guards(root, candidates(root, names));
    let folders = removable.iter().map(|path| BuildOutputFolder { path: relative(root, path), bytes: disk_bytes(path) }).collect();
    Measured { total_bytes: disk_bytes(root), folders }
}

/// The outcome of cleaning one worktree.
#[derive(Debug, Clone)]
pub struct Cleaned {
    pub removed: Vec<BuildOutputFolder>,
    pub skipped: Vec<CleanSkipped>,
    pub freed_bytes: u64,
    pub volume_freed_bytes: Option<u64>,
}

/// Remove the build output of `root` that passes every guard.
pub fn clean(root: &Path, names: &[String]) -> Cleaned {
    clean_excluding(root, names, &[])
}

/// As `clean`, never entering `excluded` folders below `root`.
pub fn clean_excluding(root: &Path, names: &[String], excluded: &[String]) -> Cleaned {
    let (found, mut skipped) = git_guards(root, candidates_excluding(root, names, excluded));
    let open = open_paths();
    let (found, in_use) = open_guard(found, root, open.as_deref());
    skipped.extend(in_use);
    let before_total = disk_bytes(root);
    let volume_before = volume_free(root);
    let mut removed = Vec::new();
    let mut sizes: HashMap<PathBuf, u64> = HashMap::new();
    for path in found {
        let bytes = disk_bytes(&path);
        sizes.insert(path.clone(), bytes);
        // A last look: the folder is still a real folder, not a symlink put in its place.
        let still_folder = std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir());
        if !still_folder {
            continue;
        }
        match std::fs::remove_dir_all(&path) {
            Ok(()) => removed.push(BuildOutputFolder { path: relative(root, &path), bytes }),
            Err(error) => {
                skipped.push(CleanSkipped { path: relative(root, &path), reason: CleanSkipReason::Failed, detail: Some(error.to_string()) })
            }
        }
    }
    let after_total = disk_bytes(root);
    let volume_after = volume_free(root);
    Cleaned {
        removed,
        skipped,
        freed_bytes: before_total.saturating_sub(after_total),
        volume_freed_bytes: volume_before.zip(volume_after).map(|(before, after)| after.saturating_sub(before)),
    }
}

/// Free space on the volume that holds `path`.
fn volume_free(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        // SAFETY: a NUL-terminated path and a zeroed statvfs to fill.
        if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
            return None;
        }
        #[allow(clippy::unnecessary_cast)]
        Some(stat.f_bavail as u64 * stat.f_frsize as u64)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// Whether `root` holds git-ignored files outside the build output cleaning would remove (a local `.env`, a
/// scratch folder). Those would go with the worktree, so bulk free-up keeps it. When git can't answer, it does.
/// `excluded` folders below `root` are ignored: a group container's nested members answer for themselves.
pub fn ignored_outside_build_output(root: &Path, names: &[String], excluded: &[String]) -> bool {
    let mut args: Vec<String> = ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", "."]
        .iter()
        .map(|arg| arg.to_string())
        .collect();
    args.extend(koko_git::exclude_pathspecs(excluded));
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    // The scrubbed helper, like every other git call here: an inherited
    // GIT_DIR or GIT_WORK_TREE must not point this check at another repository.
    let Some(output) = git(root, &args, None) else {
        return true;
    };
    let (removable, _) = git_guards(root, candidates_excluding(root, names, excluded));
    let mut accounted: Vec<String> = removable.iter().map(|path| format!("{}/", relative(root, path))).collect();
    accounted.extend(excluded.iter().map(|folder| format!("{}/", folder.trim_end_matches('/'))));
    // `--directory` also lists each folder above a removable or excluded
    // folder (`web/` above `web/node_modules/`, `api/` for an excluded `api`
    // git ignores), and the exclude pathspec does not suppress those
    // entries. A folder above the build output that git does not itself
    // ignore lists anything else ignored in it as its own entry, so its
    // bare entry is accounted for. A folder git does ignore collapses
    // everything in it into that one entry, so it may hold more than the
    // build output and keeps the worktree, unless it is itself removable
    // or excluded.
    let mut ancestors: Vec<String> = Vec::new();
    for entry in output.split(|byte| *byte == 0).filter(|entry| !entry.is_empty()).map(String::from_utf8_lossy) {
        if accounted.iter().any(|folder| entry.starts_with(folder.as_str())) {
            continue;
        }
        if entry.ends_with('/') && accounted.iter().any(|folder| folder.starts_with(entry.as_ref())) {
            ancestors.push(entry.into_owned());
            continue;
        }
        return true;
    }
    if ancestors.is_empty() {
        return false;
    }
    let input: Vec<u8> = ancestors.iter().flat_map(|entry| entry.bytes().chain([0])).collect();
    match git(root, &["check-ignore", "-z", "--stdin"], Some(&input)) {
        Some(ignored) => ignored.split(|byte| *byte == 0).any(|entry| !entry.is_empty()),
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(root: &Path, args: &[&str]) {
        let status =
            std::process::Command::new("git").arg("-C").arg(root).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").status().unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn write(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![7u8; bytes]).unwrap();
    }

    /// A repository with ignored build output, a tracked `dist/`, a `build/` git doesn't ignore, and an ignored
    /// `node_modules` a process holds open.
    fn repo() -> tempfile_dir::Dir {
        let dir = tempfile_dir::Dir::new();
        let root = dir.path();
        run(root, &["init", "-q"]);
        std::fs::write(root.join(".gitignore"), "target/\nnode_modules\n.next/\n.env\n").unwrap();
        write(&root.join("src/main.rs"), 100);
        write(&root.join("dist/app.js"), 100);
        run(root, &["add", "."]);
        run(root, &["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
        write(&root.join("target/debug/big"), 200_000);
        write(&root.join("web/node_modules/pkg/index.js"), 50_000);
        write(&root.join("app/node_modules/held.js"), 10_000);
        write(&root.join("build/out.o"), 1_000);
        dir
    }

    #[test]
    fn clean_removes_ignored_build_output_and_keeps_tracked_unignored_and_open_folders() {
        let dir = repo();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let names: Vec<String> = ["target", "node_modules", "dist", "build"].map(String::from).to_vec();
        let (found, mut skipped) = git_guards(&root, candidates(&root, &names));
        let open = vec![OpenPath { path: root.join("app/node_modules/held.js"), holder: "node (42)".into() }];
        let (found, in_use) = open_guard(found, &root, Some(&open));
        skipped.extend(in_use);
        let kept: Vec<(String, CleanSkipReason)> = skipped.iter().map(|skip| (skip.path.clone(), skip.reason)).collect();
        assert!(kept.contains(&("dist".into(), CleanSkipReason::Tracked)), "{kept:?}");
        assert!(kept.contains(&("build".into(), CleanSkipReason::NotIgnored)), "{kept:?}");
        assert!(kept.contains(&("app/node_modules".into(), CleanSkipReason::InUse)), "{kept:?}");
        let rels: Vec<String> = found.iter().map(|path| relative(&root, path)).collect();
        assert_eq!(rels, vec!["target".to_string(), "web/node_modules".to_string()]);
        // Without knowing what is open, nothing goes.
        let (none, unchecked) = open_guard(found, &root, None);
        assert!(none.is_empty() && unchecked.iter().all(|skip| skip.reason == CleanSkipReason::Unchecked));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn clean_on_disk_frees_space_and_leaves_source_and_a_file_held_open() {
        let dir = repo();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let _held = std::fs::File::open(root.join("app/node_modules/held.js")).unwrap();
        let names: Vec<String> = ["target", "node_modules", "dist", "build"].map(String::from).to_vec();
        let cleaned = clean(&root, &names);
        let removed: Vec<&str> = cleaned.removed.iter().map(|folder| folder.path.as_str()).collect();
        assert_eq!(removed, vec!["target", "web/node_modules"]);
        assert!(cleaned.freed_bytes >= 250_000, "freed {}", cleaned.freed_bytes);
        assert!(!root.join("target").exists() && !root.join("web/node_modules").exists());
        for kept in ["src/main.rs", "dist/app.js", "build/out.o", "app/node_modules/held.js", ".git/HEAD"] {
            assert!(root.join(kept).exists(), "{kept} is kept");
        }
    }

    #[test]
    fn ignored_files_outside_build_output_keep_the_worktree() {
        let dir = repo();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let names: Vec<String> = ["target", "node_modules"].map(String::from).to_vec();
        assert!(!ignored_outside_build_output(&root, &names, &[]), "only ignored build output");
        // Beside nested build output, not hidden by the folder entry above it.
        std::fs::write(root.join("app/.env"), "local").unwrap();
        assert!(ignored_outside_build_output(&root, &names, &[]), "a settings file beside build output keeps the worktree");
        std::fs::remove_file(root.join("app/.env")).unwrap();
        std::fs::create_dir(root.join(".next")).unwrap();
        assert!(ignored_outside_build_output(&root, &names, &[]), "an empty ignored folder keeps the worktree");
        std::fs::remove_dir(root.join(".next")).unwrap();
        // An ignored folder holding build output collapses into one entry,
        // so a local file beside that build output is not listed on its own.
        write(&root.join(".next/node_modules/pkg/index.js"), 10);
        std::fs::write(root.join(".next/secret"), "local").unwrap();
        assert!(ignored_outside_build_output(&root, &names, &[]), "an ignored folder may hold more than build output");
        std::fs::remove_dir_all(root.join(".next")).unwrap();
        assert!(!ignored_outside_build_output(&root, &names, &[]), "only ignored build output again");
        std::fs::write(root.join(".env"), "local").unwrap();
        assert!(ignored_outside_build_output(&root, &names, &[]), "a local settings file is not build output");
    }

    #[test]
    fn excluded_folders_are_neither_checked_nor_cleaned() {
        let dir = tempfile_dir::Dir::new();
        let root = dir.path();
        run(root, &["init", "-q"]);
        std::fs::write(root.join(".gitignore"), "api/\nnode_modules/\n").unwrap();
        write(&root.join("src/main.rs"), 10);
        run(root, &["add", "."]);
        run(root, &["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
        write(&root.join("node_modules/pkg/index.js"), 10);
        write(&root.join("api/node_modules/pkg/index.js"), 10);
        let root = std::fs::canonicalize(root).unwrap();
        let names = vec!["node_modules".to_string()];
        let excluded = vec!["api".to_string()];
        assert!(ignored_outside_build_output(&root, &names, &[]), "the nested folder counts without the exclusion");
        let listing = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", ".", ":(exclude,literal)api"])
            .output()
            .unwrap();
        let (removable, skipped) = git_guards(&root, candidates_excluding(&root, &names, &excluded));
        assert!(
            !ignored_outside_build_output(&root, &names, &excluded),
            "listing {:?} status {} stderr {:?}, removable {removable:?}, skipped {skipped:?}",
            String::from_utf8_lossy(&listing.stdout),
            listing.status,
            String::from_utf8_lossy(&listing.stderr)
        );
        let cleaned = clean_excluding(&root, &names, &excluded);
        assert_eq!(cleaned.removed.iter().map(|folder| folder.path.as_str()).collect::<Vec<_>>(), vec!["node_modules"]);
        assert!(root.join("api/node_modules/pkg/index.js").exists(), "the excluded folder is untouched");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_folder_is_never_followed_or_removed() {
        let dir = repo();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let outside = tempfile_dir::Dir::new();
        write(&outside.path().join("precious"), 10);
        std::os::unix::fs::symlink(outside.path(), root.join("web/target")).unwrap();
        let found = candidates(&root, &["target".to_string()]);
        assert_eq!(found, vec![root.join("target")]);
    }

    /// A temporary folder removed on drop, without a test-only dependency.
    mod tempfile_dir {
        pub struct Dir(std::path::PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let path = std::env::temp_dir().join(format!("koko-clean-{}", uuid::Uuid::now_v7()));
                std::fs::create_dir_all(&path).unwrap();
                Self(path)
            }
            pub fn path(&self) -> &std::path::Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }
}
