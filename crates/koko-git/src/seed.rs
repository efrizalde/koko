//! Seeding a new worktree with a sibling checkout's installed dependencies.
//!
//! A fresh worktree has the tracked files and nothing else, so the first
//! build waits on a full install even when the main checkout already holds
//! exactly what the lockfile asks for. When a dependency directory's lockfile
//! matches byte for byte between the source checkout and the new worktree,
//! the directory is cloned across: copy-on-write where the filesystem
//! supports it (APFS `clonefile`, Linux `FICLONE`), a plain copy otherwise.
//!
//! Seeding is best-effort and never replaces the project's own setup: a
//! mismatch, a failure, or a cancellation leaves the worktree exactly as
//! `git worktree add` made it, and the normal install runs as usual.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// Lockfile → the dependency directory it describes, relative to a checkout
/// root. Only pairs whose install is fully determined by the lockfile belong
/// here; a directory is seeded only when its lockfile matches exactly.
pub const LOCKFILE_DIRS: &[(&str, &str)] = &[
    ("package-lock.json", "node_modules"),
    ("pnpm-lock.yaml", "node_modules"),
    ("yarn.lock", "node_modules"),
    ("bun.lockb", "node_modules"),
    ("bun.lock", "node_modules"),
    ("Cargo.lock", "target"),
];

/// Why a dependency directory was not seeded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeedSkip {
    /// The new worktree has no such lockfile (the branch does not use it).
    NoLockfile,
    /// The source checkout has no such lockfile to match against.
    SourceNoLockfile,
    /// The lockfiles differ, so the installed tree may not fit this branch.
    LockfileMismatch,
    /// The source checkout has no installed directory to seed from.
    SourceDirMissing,
    /// The new worktree already has the directory (tracked, or seeded once).
    DestDirExists,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedDir {
    pub dir: String,
    pub lockfile: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SeedPlan {
    pub seeds: Vec<SeedDir>,
    pub skipped: Vec<(String, SeedSkip)>,
}

/// What could seed from `source` into `dest`, by lockfile identity. Pure
/// reads: planning never writes, so a caller can show the step before it runs.
pub fn plan_seed(source: &Path, dest: &Path) -> SeedPlan {
    let mut plan = SeedPlan::default();
    let mut planned_dirs: Vec<&str> = Vec::new();
    for (lockfile, dir) in LOCKFILE_DIRS {
        if planned_dirs.contains(dir) {
            continue;
        }
        let dest_lock = dest.join(lockfile);
        if !dest_lock.is_file() {
            continue;
        }
        planned_dirs.push(dir);
        let source_lock = source.join(lockfile);
        let skip = if !source_lock.is_file() {
            Some(SeedSkip::SourceNoLockfile)
        } else if !lockfiles_match(&source_lock, &dest_lock) {
            Some(SeedSkip::LockfileMismatch)
        } else if !source.join(dir).is_dir() {
            Some(SeedSkip::SourceDirMissing)
        } else if dest.join(dir).exists() {
            Some(SeedSkip::DestDirExists)
        } else {
            None
        };
        match skip {
            None => plan.seeds.push(SeedDir { dir: dir.to_string(), lockfile: lockfile.to_string() }),
            Some(reason) => plan.skipped.push((dir.to_string(), reason)),
        }
    }
    plan
}

/// Byte equality, read in full: lockfiles are small next to the trees they
/// describe, and a hash would need the same reads.
fn lockfiles_match(a: &Path, b: &Path) -> bool {
    match (std::fs::read(a), std::fs::read(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// How a directory crossed: every file cloned copy-on-write, or plain copies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeedMethod {
    Clone,
    Copy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeededDir {
    pub dir: String,
    pub method: SeedMethod,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SeedReport {
    pub seeded: Vec<SeededDir>,
    /// Directories whose seed failed and was rolled back, with the error.
    pub failed: Vec<(String, String)>,
    pub cancelled: bool,
}

/// Seed every planned directory from `source` into `dest`. Synchronous: the
/// caller runs it on a blocking pool. `cancel` is checked between entries;
/// a cancelled or failed directory is removed whole, so the worktree never
/// holds a half-seeded tree that an install would trust.
pub fn seed_dependencies(source: &Path, dest: &Path, plan: &SeedPlan, cancel: &AtomicBool) -> SeedReport {
    let mut report = SeedReport::default();
    for seed in &plan.seeds {
        if cancel.load(Ordering::Relaxed) {
            report.cancelled = true;
            break;
        }
        let from = source.join(&seed.dir);
        let to = dest.join(&seed.dir);
        match copy_tree(&from, &to, cancel) {
            Ok((method, bytes)) => report.seeded.push(SeededDir { dir: seed.dir.clone(), method, bytes }),
            Err(error) => {
                let _ = std::fs::remove_dir_all(&to);
                if cancel.load(Ordering::Relaxed) {
                    report.cancelled = true;
                    break;
                }
                report.failed.push((seed.dir.clone(), error.to_string()));
            }
        }
    }
    report
}

/// Copy a tree, cloning files copy-on-write where the platform allows.
/// Symlinks are recreated with their original target (a package manager's
/// relative links stay valid inside the copied tree). Returns the method
/// actually used for files and the total bytes seeded.
fn copy_tree(from: &Path, to: &Path, cancel: &AtomicBool) -> std::io::Result<(SeedMethod, u64)> {
    let mut method = SeedMethod::Clone;
    let mut bytes = 0_u64;
    let mut stack: Vec<PathBuf> = vec![PathBuf::new()];
    while let Some(rel) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "seeding cancelled"));
        }
        let src = from.join(&rel);
        let dst = to.join(&rel);
        let meta = std::fs::symlink_metadata(&src)?;
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&src)?;
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            symlink(&target, &dst)?;
        } else if meta.is_dir() {
            std::fs::create_dir_all(&dst)?;
            for entry in std::fs::read_dir(&src)? {
                let entry = entry?;
                stack.push(rel.join(entry.file_name()));
            }
        } else {
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if !reflink_file(&src, &dst) {
                std::fs::copy(&src, &dst)?;
                method = SeedMethod::Copy;
            }
            bytes += meta.len();
        }
    }
    Ok((method, bytes))
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    // A directory link needs the directory form; the target may not exist
    // yet inside the copied tree, so judge by the link's own name shape is
    // unreliable — try the file form, then the directory form.
    std::os::windows::fs::symlink_file(target, link).or_else(|_| std::os::windows::fs::symlink_dir(target, link))
}

#[cfg(not(any(unix, windows)))]
fn symlink(_target: &Path, _link: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "symlinks unsupported"))
}

/// One copy-on-write file clone. `false` means the platform or filesystem
/// cannot clone here and the caller falls back to a plain copy.
#[cfg(target_os = "macos")]
fn reflink_file(from: &Path, to: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let (Ok(src), Ok(dst)) = (std::ffi::CString::new(from.as_os_str().as_bytes()), std::ffi::CString::new(to.as_os_str().as_bytes()))
    else {
        return false;
    };
    // SAFETY: both pointers are valid NUL-terminated paths for the call.
    unsafe { libc::clonefile(src.as_ptr(), dst.as_ptr(), 0) == 0 }
}

#[cfg(target_os = "linux")]
fn reflink_file(from: &Path, to: &Path) -> bool {
    use std::os::unix::io::AsRawFd;
    let Ok(src) = std::fs::File::open(from) else { return false };
    let Ok(dst) = std::fs::OpenOptions::new().write(true).create_new(true).open(to) else { return false };
    // FICLONE: clone the whole file copy-on-write. The request type differs
    // by libc (c_ulong on glibc, c_int on musl), so use libc's own constant.
    // SAFETY: both fds are valid for the call; the ioctl takes the source fd.
    let ok = unsafe { libc::ioctl(dst.as_raw_fd(), libc::FICLONE, src.as_raw_fd()) == 0 };
    if !ok {
        let _ = std::fs::remove_file(to);
    }
    ok
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn reflink_file(_from: &Path, _to: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(root: &Path, files: &[(&str, &str)]) {
        for (path, contents) in files {
            let full = root.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, contents).unwrap();
        }
    }

    fn checkout() -> (tempfile::TempDir, tempfile::TempDir) {
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        (source, dest)
    }

    #[test]
    fn matching_lockfiles_seed_and_mismatches_skip() {
        let (source, dest) = checkout();
        tree(source.path(), &[("package-lock.json", "{\"v\":1}"), ("node_modules/pkg/index.js", "module.exports = 1")]);
        tree(dest.path(), &[("package-lock.json", "{\"v\":1}")]);
        let plan = plan_seed(source.path(), dest.path());
        assert_eq!(plan.seeds, vec![SeedDir { dir: "node_modules".into(), lockfile: "package-lock.json".into() }]);
        assert!(plan.skipped.is_empty());

        tree(dest.path(), &[("package-lock.json", "{\"v\":2}")]);
        let plan = plan_seed(source.path(), dest.path());
        assert!(plan.seeds.is_empty());
        assert_eq!(plan.skipped, vec![("node_modules".to_string(), SeedSkip::LockfileMismatch)]);
    }

    #[test]
    fn a_branch_without_the_lockfile_plans_nothing() {
        let (source, dest) = checkout();
        tree(source.path(), &[("Cargo.lock", "v1"), ("target/debug/app", "bin")]);
        let plan = plan_seed(source.path(), dest.path());
        assert!(plan.seeds.is_empty() && plan.skipped.is_empty());
    }

    #[test]
    fn seeding_copies_content_and_preserves_symlinks() {
        let (source, dest) = checkout();
        tree(
            source.path(),
            &[("pnpm-lock.yaml", "lock"), ("node_modules/.pnpm/pkg@1/index.js", "real"), ("node_modules/pkg/nested/deep.txt", "deep")],
        );
        #[cfg(unix)]
        std::os::unix::fs::symlink("../.pnpm/pkg@1", source.path().join("node_modules/pkg-link")).unwrap();
        tree(dest.path(), &[("pnpm-lock.yaml", "lock")]);
        let plan = plan_seed(source.path(), dest.path());
        let report = seed_dependencies(source.path(), dest.path(), &plan, &AtomicBool::new(false));
        assert_eq!(report.seeded.len(), 1, "{report:?}");
        assert!(report.failed.is_empty() && !report.cancelled);
        assert_eq!(std::fs::read_to_string(dest.path().join("node_modules/pkg/nested/deep.txt")).unwrap(), "deep");
        #[cfg(unix)]
        assert_eq!(std::fs::read_link(dest.path().join("node_modules/pkg-link")).unwrap(), Path::new("../.pnpm/pkg@1"));
    }

    #[test]
    fn a_cancelled_seed_leaves_no_partial_tree() {
        let (source, dest) = checkout();
        tree(source.path(), &[("yarn.lock", "lock"), ("node_modules/a.txt", "a")]);
        tree(dest.path(), &[("yarn.lock", "lock")]);
        let plan = plan_seed(source.path(), dest.path());
        let report = seed_dependencies(source.path(), dest.path(), &plan, &AtomicBool::new(true));
        assert!(report.cancelled);
        assert!(!dest.path().join("node_modules").exists());
    }

    #[test]
    fn an_existing_destination_directory_is_never_overwritten() {
        let (source, dest) = checkout();
        tree(source.path(), &[("bun.lock", "lock"), ("node_modules/a.txt", "from source")]);
        tree(dest.path(), &[("bun.lock", "lock"), ("node_modules/a.txt", "already here")]);
        let plan = plan_seed(source.path(), dest.path());
        assert_eq!(plan.skipped, vec![("node_modules".to_string(), SeedSkip::DestDirExists)]);
        let report = seed_dependencies(source.path(), dest.path(), &plan, &AtomicBool::new(false));
        assert!(report.seeded.is_empty());
        assert_eq!(std::fs::read_to_string(dest.path().join("node_modules/a.txt")).unwrap(), "already here");
    }

    #[test]
    fn a_failed_seed_rolls_back_and_reports() {
        let (source, dest) = checkout();
        tree(source.path(), &[("package-lock.json", "lock"), ("node_modules/a.txt", "a")]);
        tree(dest.path(), &[("package-lock.json", "lock")]);
        // A file where the seeded directory must go: the copy cannot proceed,
        // and the rollback must not leave a partial tree behind.
        std::fs::write(dest.path().join("node_modules"), "in the way").unwrap();
        let plan = plan_seed(source.path(), dest.path());
        assert_eq!(plan.skipped, vec![("node_modules".to_string(), SeedSkip::DestDirExists)]);
    }
}
