//! The file behind a thread's image reference (`GET /threads/{id}/image`): where the reference points, whether it is a
//! regular file on this computer's own disks, and its bytes, bounded. Everything here blocks (a hung network mount can
//! hold any step); the route runs it on the blocking pool under a timeout.

use std::fs::{File, Metadata};
use std::io::Read;
use std::path::{Component, Path, PathBuf, Prefix};

/// Enough of a file to tell an image by its content (`image_mime`).
const HEADER_BYTES: usize = 16;

/// Why a reference gave no image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageError {
    /// It names no regular file on this computer's own disks.
    NotFound,
    /// Larger than the limit.
    TooLarge,
    /// Not a PNG, JPEG, GIF, WebP or AVIF by its content.
    NotImage,
    /// The file was found but could not be read.
    Unreadable,
}

#[derive(Debug)]
pub(crate) struct Image {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    /// The file's version (`version`), for the route's `ETag`.
    pub version: String,
}

/// What a reference gives a caller that may already hold a version of it.
#[derive(Debug)]
pub(crate) enum Loaded {
    /// The file is still the version the caller named: nothing was read.
    Unchanged(String),
    Fresh(Image),
}

/// A file's version: its size and modified time. An agent that saves a new screenshot over an old one changes it, so a
/// client that cached the old tile learns it is stale without the file being read or decoded again.
pub(crate) fn version(meta: &Metadata) -> String {
    let modified = meta.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |at| at.as_nanos());
    format!("{:x}-{modified:x}", meta.len())
}

/// The image a thread's reference names, read whole, at most `limit` bytes, unless it is still version `known`. `root`
/// is the thread's folder, `home` the user's (`~/`). Blocks.
pub(crate) fn load(root: &Path, home: Option<&Path>, reference: &str, limit: usize, known: Option<&str>) -> Result<Loaded, ImageError> {
    let (path, meta) = resolve(root, home, reference).ok_or(ImageError::NotFound)?;
    let version = version(&meta);
    if known == Some(version.as_str()) {
        return Ok(Loaded::Unchanged(version));
    }
    let file = open_regular(&path, &meta).map_err(|_| ImageError::NotFound)?;
    let (mime, bytes) = read_image(file, meta.len(), limit)?;
    Ok(Loaded::Fresh(Image { mime, bytes, version }))
}

/// A file's bytes when it is an image: the size first (a file over the limit is not read at all), then the header (a
/// file that is not an image is refused before the rest is read), then the rest, never more than the limit.
fn read_image(mut file: impl Read, len: u64, limit: usize) -> Result<(&'static str, Vec<u8>), ImageError> {
    if len > limit as u64 {
        return Err(ImageError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(HEADER_BYTES);
    (&mut file).take(HEADER_BYTES as u64).read_to_end(&mut bytes).map_err(|_| ImageError::Unreadable)?;
    let mime = image_mime(&bytes).ok_or(ImageError::NotImage)?;
    // The file can have grown since its size was read.
    let rest = (limit + 1).saturating_sub(bytes.len()) as u64;
    file.take(rest).read_to_end(&mut bytes).map_err(|_| ImageError::Unreadable)?;
    if bytes.len() > limit {
        return Err(ImageError::TooLarge);
    }
    Ok((mime, bytes))
}

/// The regular file a thread's image reference names and its metadata, or `None`. `reference` is the path as the
/// message wrote it: relative to the thread's folder (`root`), absolute, `~/…` or `file://…` (percent-encoding is tried
/// when the literal path is missing). Any folder works: an agent in a worktree or another checkout shows its images
/// wherever it saved them (ADE-122). What makes it an image is its content, checked when it is read, with the size
/// limit; the route stays behind the daemon's token and the thread it is asked for.
///
/// Only this computer's own disks: a network share would make the daemon connect out, with the user's credentials,
/// just to look. A path that shows a share (`\\host\share`, a mapped network drive on Windows) is refused before it is
/// touched; the resolved path is checked again, which catches a local link to a share (resolving it has contacted the
/// share by then, but nothing is read from it). Device and kernel folders (`/dev`, `/proc`, `/sys`) are refused too:
/// `/dev/fd/N` on macOS is a file the daemon has open.
pub(crate) fn resolve(root: &Path, home: Option<&Path>, reference: &str) -> Option<(PathBuf, Metadata)> {
    image_targets(reference.trim(), root, home).into_iter().find_map(|target| resolve_local_file(&target))
}

pub(crate) fn resolve_local_file(target: &Path) -> Option<(PathBuf, Metadata)> {
    if !local_path(target) || !drive_is_local(target) {
        return None;
    }
    let path = std::fs::canonicalize(target).ok()?;
    if !local_path(&path) || !drive_is_local(&path) || special_path(&path) {
        return None;
    }
    let meta = std::fs::metadata(&path).ok()?;
    (meta.is_file() && local_mount(&path, &meta)).then_some((path, meta))
}

/// A path on this computer's own disks by its form: no UNC share and no device namespace (`\\host\x`, `\\?\UNC\…`,
/// `\\.\…`). Paths have no such prefix off Windows.
pub(crate) fn local_path(path: &Path) -> bool {
    match path.components().next() {
        Some(Component::Prefix(prefix)) => matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
        _ => true,
    }
}

/// A path in a device or kernel folder, whose "files" are not files on a disk.
fn special_path(path: &Path) -> bool {
    cfg!(unix) && ["/dev", "/proc", "/sys"].iter().any(|folder| path.starts_with(folder))
}

/// On Windows, a drive letter that is not a network drive (`GetDriveTypeW`, which asks no server). Everywhere else, and
/// for paths without a drive letter, true.
#[cfg(windows)]
fn drive_is_local(path: &Path) -> bool {
    /// `DRIVE_REMOTE` from `GetDriveTypeW`.
    const DRIVE_REMOTE: u32 = 4;
    let Some(Component::Prefix(prefix)) = path.components().next() else { return true };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else { return true };
    let root: Vec<u16> = format!("{}:\\", letter as char).encode_utf16().chain([0]).collect();
    // SAFETY: `root` is a NUL-terminated UTF-16 string that outlives the call.
    let kind = unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
    kind != DRIVE_REMOTE
}

#[cfg(not(windows))]
fn drive_is_local(_path: &Path) -> bool {
    true
}

/// On macOS, a file system mounted as local (`MNT_LOCAL`): no NFS, SMB, AFP or WebDAV mount.
#[cfg(target_os = "macos")]
fn local_mount(path: &Path, _meta: &Metadata) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    let mut stats = std::mem::MaybeUninit::<libc::statfs>::zeroed();
    // SAFETY: `path` is NUL-terminated and `stats` is a writable `statfs` the call fills in.
    if unsafe { libc::statfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: `statfs` returned 0, so it filled `stats` in.
    let stats = unsafe { stats.assume_init() };
    stats.f_flags & libc::MNT_LOCAL as u32 != 0
}

/// On Linux, a file system that is not a known network one (NFS, SMB/CIFS, AFS, Ceph, GlusterFS, and FUSE file
/// systems over the network such as sshfs and rclone), by the mount table entry of the file's device.
#[cfg(target_os = "linux")]
fn local_mount(_path: &Path, meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(table) = std::fs::read_to_string("/proc/self/mountinfo") else { return true };
    let dev = meta.dev();
    mount_type(&table, libc::major(dev), libc::minor(dev)).is_none_or(|kind| !network_file_system(kind))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn local_mount(_path: &Path, _meta: &Metadata) -> bool {
    true
}

/// The file system type of the mount whose device is `major:minor`, from `/proc/self/mountinfo` (`36 35 98:0 /root
/// /mount opts … - ext4 /dev/sda1 rw`).
#[cfg(any(target_os = "linux", test))]
fn mount_type(table: &str, major: u32, minor: u32) -> Option<&str> {
    let device = format!("{major}:{minor}");
    table.lines().find_map(|line| {
        if line.split(' ').nth(2)? != device {
            return None;
        }
        line.split_once(" - ")?.1.split(' ').next()
    })
}

#[cfg(any(target_os = "linux", test))]
fn network_file_system(kind: &str) -> bool {
    const NETWORK: &[&str] = &[
        "cifs",
        "smb3",
        "smbfs",
        "ncpfs",
        "afs",
        "ceph",
        "glusterfs",
        "davfs",
        "fuse.sshfs",
        "fuse.rclone",
        "fuse.s3fs",
        "fuse.gcsfuse",
        "fuse.davfs2",
        "fuse.curlftpfs",
        "fuse.smbnetfs",
    ];
    kind.starts_with("nfs") || NETWORK.contains(&kind)
}

/// Open the file `expected` describes, for reading. On Unix the open does not block (a FIFO swapped in since `expected`
/// was read cannot hold the thread), and the open file must be a regular file with `expected`'s device and inode.
#[cfg(unix)]
pub(crate) fn open_regular(path: &Path, expected: &Metadata) -> std::io::Result<File> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.dev() != expected.dev() || meta.ino() != expected.ino() {
        return Err(std::io::Error::other("not the regular file that was looked at"));
    }
    let fd = file.as_raw_fd();
    // SAFETY: `fd` stays open while `file` lives; F_GETFL and F_SETFL only read and change its status flags.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    // SAFETY: as above.
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(file)
}

#[cfg(not(unix))]
pub(crate) fn open_regular(path: &Path, _expected: &Metadata) -> std::io::Result<File> {
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        let final_path = crate::files::handle_final_path(file.as_handle()).map_err(std::io::Error::other)?;
        if final_path != path || !local_path(&final_path) || !drive_is_local(&final_path) {
            return Err(std::io::Error::other("opened handle redirected outside expected local path"));
        }
    }
    Ok(file)
}

/// Where a reference points, without touching the file system: `file://` stripped, `~/` expanded, relative paths
/// joined to the thread's folder, `.` and `..` resolved lexically. The literal form first, so a file really named
/// with encoded text wins, then the strictly percent-decoded one (`percent_decode`), which then faces the same
/// local-disk, device-folder, and content checks as the literal form.
fn image_targets(reference: &str, root: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let literal = reference.strip_prefix("file://localhost").or_else(|| reference.strip_prefix("file://")).unwrap_or(reference);
    let mut targets = Vec::new();
    for raw in [Some(literal.to_string()), percent_decode(literal)].into_iter().flatten() {
        if raw.is_empty() {
            continue;
        }
        let joined = match raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
            Some(rest) => match home {
                Some(home) => home.join(rest),
                None => continue,
            },
            None => root.join(&raw),
        };
        let mut target = PathBuf::new();
        for part in joined.components() {
            match part {
                Component::CurDir => {}
                Component::ParentDir => {
                    target.pop();
                }
                part => target.push(part),
            }
        }
        if !targets.contains(&target) {
            targets.push(target);
        }
    }
    targets
}

/// The percent-decoded form of a reference, or `None` when there is nothing to decode or the decode is not a plain
/// renaming of the same path. Decoding is per segment and strict: every `%` must carry two hex digits, and a decoded
/// segment may not gain a separator, a colon, or a control character, become `.` or `..`, end in a dot or space
/// (which Windows strips, so `name.png%20` would name `name.png`), or turn the first segment into `~` or a drive
/// letter. So encoding can spell a space or a letter in a name, never a step to another folder, a share, or a device
/// path; those stay spelled literally, where the checks in `resolve_local_file` and the content checks refuse them
/// the same way. The literal form is always tried first, so a file really named with the encoded text wins.
fn percent_decode(text: &str) -> Option<String> {
    if !text.contains('%') {
        return None;
    }
    let mut out = String::with_capacity(text.len());
    for (index, segment) in text.split_inclusive(['/', '\\']).enumerate() {
        let (name, separator) = match segment.strip_suffix(['/', '\\']) {
            Some(name) => (name, &segment[name.len()..]),
            None => (segment, ""),
        };
        if !name.contains('%') {
            out.push_str(segment);
            continue;
        }
        let bytes = name.as_bytes();
        let mut decoded = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                let byte = u8::from_str_radix(name.get(i + 1..i + 3)?, 16).ok()?;
                if matches!(byte, b'/' | b'\\' | b':') || byte < 0x20 || byte == 0x7f {
                    return None;
                }
                decoded.push(byte);
                i += 3;
            } else {
                if bytes[i] < 0x20 || bytes[i] == 0x7f {
                    return None;
                }
                decoded.push(bytes[i]);
                i += 1;
            }
        }
        let decoded = String::from_utf8(decoded).ok()?;
        let drive = decoded.len() == 2 && decoded.as_bytes()[0].is_ascii_alphabetic() && decoded.ends_with(':');
        if matches!(decoded.as_str(), "." | "..") || decoded.ends_with(['.', ' ']) || drive || (index == 0 && decoded == "~") {
            return None;
        }
        out.push_str(&decoded);
        out.push_str(separator);
    }
    Some(out)
}

pub(crate) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[255, 216, 255]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.get(4..8) == Some(b"ftyp") && matches!(bytes.get(8..12), Some(b"avif" | b"avis")) {
        Some("image/avif")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{ImageError, Loaded, image_targets, load, local_path, percent_decode, read_image, resolve, special_path};
    use std::path::{Path, PathBuf};

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    #[test]
    fn image_references_resolve_relative_absolute_home_and_file_urls() {
        let root = Path::new("/work/ade");
        let home = Path::new("/home/me");
        let targets = |reference: &str| image_targets(reference, root, Some(home));
        assert_eq!(targets(".screenshots/a.png"), [root.join(".screenshots/a.png")]);
        assert_eq!(targets("./shots/../a.png"), [root.join("a.png")]);
        assert_eq!(targets("/elsewhere/b.png"), [PathBuf::from("/elsewhere/b.png")]);
        assert_eq!(targets("~/Desktop/c.png"), [home.join("Desktop/c.png")]);
        assert_eq!(targets("file:///tmp/d.png"), [PathBuf::from("/tmp/d.png")]);
        assert_eq!(targets("a%20b.png"), [root.join("a%20b.png"), root.join("a b.png")]);
        assert!(image_targets("~/x.png", root, None).is_empty(), "no home folder, no `~/`");
        assert_eq!(percent_decode("a%20b%C3%A4.png").as_deref(), Some("a bä.png"));
        assert_eq!(percent_decode("plain.png"), None);
    }

    // A model writes a space as `%20`: that spelling finds the file, a file really named with the encoded text
    // still wins, and encoding never spells a step elsewhere.
    #[test]
    fn percent_encoded_names_resolve_without_spelling_a_step_elsewhere() {
        for (reference, decoded) in [("my%20shots/a+b%20c.png", Some("my shots/a+b c.png")), ("a%2Eb.png", Some("a.b.png"))] {
            assert_eq!(percent_decode(reference).as_deref(), decoded, "{reference}");
        }
        for reference in [
            "shots%2Fsecret.png",
            "shots%5Csecret.png",
            "%2e%2e/outside.png",
            ".%2e/outside.png",
            "..%2foutside.png",
            "%2e/outside.png",
            "C%3A/secret.png",
            "%43:/secret.png",
            "%7E/secret.png",
            "a%00b.png",
            "a%1Fb.png",
            "a%7Fb.png",
            "secret.png%20",
            "folder%2E/secret.png",
            "100%zz.png",
            "100%.png",
            "a%FFb.png",
        ] {
            assert_eq!(percent_decode(reference), None, "{reference}");
        }

        let base = std::env::temp_dir().join(format!("koko-image-encoded-{}", uuid::Uuid::now_v7()));
        let (root, outside) = (base.join("thread"), base.join("outside"));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("a b.png"), PNG).unwrap();
        std::fs::write(root.join("sub/shot.png"), PNG).unwrap();
        std::fs::write(outside.join("secret.png"), PNG).unwrap();
        let find = |reference: &str| resolve(&root, None, reference).map(|(path, _)| path);
        let canonical = |path: PathBuf| std::fs::canonicalize(path).unwrap();
        assert_eq!(find("a%20b.png"), Some(canonical(root.join("a b.png"))), "the encoded spelling finds the file");
        std::fs::write(root.join("a%20b.png"), PNG).unwrap();
        assert_eq!(find("a%20b.png"), Some(canonical(root.join("a%20b.png"))), "the literal name wins");
        assert_eq!(find("sub%2Fshot.png"), None, "an encoded separator is no separator");
        assert_eq!(find("%2e%2e/outside/secret.png"), None, "an encoded dot-dot segment steps nowhere");
        assert_eq!(find("../outside/secret.png"), Some(canonical(outside.join("secret.png"))), "the literal form is unchanged");
        // A sensitive folder spelled with one encoded letter faces the same refusal as its literal form.
        #[cfg(unix)]
        assert_eq!(find("/%64ev/fd/0"), None);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn only_local_disks_are_looked_at() {
        assert!(local_path(Path::new("/Users/me/a.png")));
        #[cfg(windows)]
        {
            assert!(local_path(Path::new(r"C:\Users\me\a.png")));
            assert!(local_path(Path::new(r"\\?\C:\Users\me\a.png")));
            for share in [r"\\host\share\a.png", r"\\?\UNC\host\share\a.png", r"\\.\pipe\x", "//host/share/a.png"] {
                assert!(!local_path(Path::new(share)), "{share}");
            }
        }
    }

    // macOS: `/dev/fd/3` stats as a regular file and is one the daemon holds open.
    #[test]
    fn device_and_kernel_folders_are_refused() {
        for path in ["/dev/fd/3", "/dev/stdin", "/proc/self/fd/3", "/proc/self/environ", "/sys/kernel/x"] {
            assert_eq!(special_path(Path::new(path)), cfg!(unix), "{path}");
        }
        assert!(!special_path(Path::new("/devices/a.png")));
        assert!(!special_path(Path::new("/Users/me/dev/a.png")));
        #[cfg(unix)]
        {
            // A link that resolves into one is refused too.
            let base = std::env::temp_dir().join(format!("koko-image-dev-{}", uuid::Uuid::now_v7()));
            std::fs::create_dir_all(&base).unwrap();
            std::os::unix::fs::symlink("/dev/null", base.join("null.png")).unwrap();
            assert!(resolve(&base, None, "null.png").is_none());
            assert!(resolve(&base, None, "/dev/fd/0").is_none());
            std::fs::remove_dir_all(base).unwrap();
        }
    }

    // ADE-122: an image is served from wherever it is; what it has to be is a regular file.
    #[test]
    fn an_image_path_is_any_regular_file_inside_or_outside_the_thread_folder() {
        let base = std::env::temp_dir().join(format!("koko-image-path-{}", uuid::Uuid::now_v7()));
        let (root, outside, home) = (base.join("thread"), base.join("other-checkout"), base.join("home"));
        for folder in [&root, &outside, &home.join("Pictures")] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(root.join("in.png"), "x").unwrap();
        std::fs::write(outside.join("out.png"), "x").unwrap();
        std::fs::write(home.join("Pictures/shot.png"), "x").unwrap();
        let find = |reference: &str| resolve(&root, Some(&home), reference).map(|(path, _)| path);
        let canonical = |path: PathBuf| std::fs::canonicalize(path).unwrap();
        assert_eq!(find("in.png"), Some(canonical(root.join("in.png"))));
        assert_eq!(find("../other-checkout/out.png"), Some(canonical(outside.join("out.png"))));
        assert_eq!(find(&outside.join("out.png").to_string_lossy()), Some(canonical(outside.join("out.png"))));
        assert_eq!(find("~/Pictures/shot.png"), Some(canonical(home.join("Pictures/shot.png"))));
        assert_eq!(find("missing.png"), None);
        assert_eq!(find(&outside.to_string_lossy()), None, "a folder is no image");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_file_over_the_limit_is_refused_before_it_is_read() {
        struct Unread;
        impl std::io::Read for Unread {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                panic!("read a file whose size was already over the limit")
            }
        }
        assert_eq!(read_image(Unread, 101, 100).unwrap_err(), ImageError::TooLarge);
        // One that grew past the limit after its size was read is cut off at the limit.
        let grown = [PNG, &[0; 200]].concat();
        assert_eq!(read_image(&grown[..], 50, 100).unwrap_err(), ImageError::TooLarge);
        assert_eq!(read_image(&b"GIF? no"[..], 7, 100).unwrap_err(), ImageError::NotImage);
        let (mime, bytes) = read_image(PNG, PNG.len() as u64, 100).unwrap();
        assert_eq!((mime, bytes.as_slice()), ("image/png", PNG));
    }

    // A FIFO swapped in for the file between its check and its open must not hold a blocking thread for good.
    #[cfg(unix)]
    #[test]
    fn a_fifo_in_place_of_the_checked_file_is_refused_without_blocking() {
        let base = std::env::temp_dir().join(format!("koko-image-fifo-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&base).unwrap();
        let (file, fifo) = (base.join("shot.png"), base.join("swap.png"));
        std::fs::write(&file, PNG).unwrap();
        let checked = std::fs::metadata(&file).unwrap();
        let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: `name` is a NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(resolve(&base, None, "swap.png").is_none(), "a FIFO is no regular file");
        let (sent, opened) = std::sync::mpsc::channel();
        let path = fifo.clone();
        std::thread::spawn(move || {
            let _ = sent.send(super::open_regular(&path, &checked).is_err());
        });
        assert_eq!(opened.recv_timeout(std::time::Duration::from_secs(10)), Ok(true), "refused, and at once");
        // The checked file itself opens, and reads normally after the open.
        let (path, meta) = resolve(&base, None, "shot.png").unwrap();
        let (_, bytes) = read_image(super::open_regular(&path, &meta).unwrap(), meta.len(), 100).unwrap();
        assert_eq!(bytes, PNG);
        std::fs::remove_dir_all(base).unwrap();
    }

    // A screenshot saved again at the same path is a new version: a tile cached from the old one is told so, and one that
    // is current is answered without the file being read.
    #[test]
    fn a_file_saved_again_at_the_same_path_is_a_new_version() {
        let base = std::env::temp_dir().join(format!("koko-image-version-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("shot.png"), PNG).unwrap();
        let fresh = |known: Option<&str>| match load(&base, None, "shot.png", 100, known).unwrap() {
            Loaded::Fresh(image) => Some(image),
            Loaded::Unchanged(_) => None,
        };
        let first = fresh(None).expect("nothing known, so it is read");
        assert_eq!(first.bytes, PNG);
        assert!(fresh(Some(&first.version)).is_none(), "the version the caller holds is not read again");
        let saved_again = [PNG, b"more"].concat();
        std::fs::write(base.join("shot.png"), &saved_again).unwrap();
        let second = fresh(Some(&first.version)).expect("a new version is read");
        assert_ne!(second.version, first.version);
        assert_eq!(second.bytes, saved_again);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn network_mounts_are_known_by_their_mount_table_entry() {
        let table = "22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw\n\
                     40 22 0:45 / /mnt/nas rw,relatime shared:20 - nfs4 nas:/export rw,vers=4.2\n\
                     41 22 0:46 / /mnt/share rw shared:21 - cifs //host/share rw\n\
                     42 22 0:47 / /home/me/remote rw,nosuid,nodev shared:22 - fuse.sshfs me@host:/ rw\n\
                     43 22 0:48 / /mnt/c rw,noatime - 9p drvfs rw\n";
        let kind = |major, minor| super::mount_type(table, major, minor);
        assert_eq!(kind(8, 2), Some("ext4"));
        assert_eq!(kind(0, 45), Some("nfs4"));
        assert_eq!(kind(9, 9), None);
        for (minor, network) in [(45, true), (46, true), (47, true), (48, false)] {
            assert_eq!(super::network_file_system(kind(0, minor).unwrap()), network, "0:{minor}");
        }
        assert!(!super::network_file_system("ext4"));
    }

    #[cfg(windows)]
    #[test]
    fn k11_open_regular_verifies_handle_final_path_and_blocks_junction_redirect() {
        let base = std::env::temp_dir().join(format!("koko-image-win-{}", uuid::Uuid::now_v7()));
        let real_dir = base.join("real");
        let mount_dir = base.join("mount");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::create_dir_all(&mount_dir).unwrap();
        std::fs::write(real_dir.join("shot.png"), PNG).unwrap();
        let link = mount_dir.join("link");
        junction::create(&real_dir, &link).unwrap();

        // Legitimate canonical local path loads and passes handle final-path check.
        let Loaded::Fresh(image) = load(&real_dir, None, "shot.png", 100, None).unwrap() else { panic!("nothing known, so it is read") };
        assert_eq!(image.bytes, PNG);

        // Passing a reparse/junction path directly to open_regular simulates a swap after resolve and is rejected.
        let uncanon_via_link = std::fs::canonicalize(&mount_dir).unwrap().join("link").join("shot.png");
        let meta = std::fs::metadata(real_dir.join("shot.png")).unwrap();
        assert!(super::open_regular(&uncanon_via_link, &meta).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}
