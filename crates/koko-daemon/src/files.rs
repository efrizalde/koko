//! Project file listing for @mentions: `git ls-files` where there is a
//! repository (so ignores apply), a bounded walk otherwise.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;

pub(crate) const MAX_FILES: usize = 20_000;
const MAX_INDEX_SLOTS: usize = 8;
/// How long a file index or a directory listing may be reused. This is the
/// staleness bound: a new file appears at the latest on the first query after
/// its directory entry (or the workspace index) expires, three seconds after
/// it was read. Delivery is re-checked against the live filesystem, so a
/// cached result never outlives a revoked permission, a refusal, a type
/// change, or a deletion.
const INDEX_CACHE_TTL: Duration = Duration::from_secs(3);
const MAX_DIR_SLOTS: usize = 64;
/// Listings larger than this are served fresh and not retained, so one huge
/// directory cannot set the cache's memory floor.
const MAX_CACHED_DIR_ENTRIES: usize = 2_048;
const MAX_PANEL_SEARCHES: usize = 256;
pub(crate) const SKIP_DIRS: &[&str] =
    &[".git", "node_modules", "target", ".next", "dist", "build", ".venv", "venv", "__pycache__", ".cache"];

/// An entry's change time as the wire carries it; unreadable times are absent, never epoch.
fn modified_at(meta: &std::fs::Metadata) -> Option<chrono::DateTime<chrono::Utc>> {
    meta.modified().ok().map(chrono::DateTime::<chrono::Utc>::from)
}

struct CachedIndex {
    loaded_at: Instant,
    files: Arc<Vec<String>>,
    folders: std::sync::OnceLock<Vec<String>>,
}

type IndexSlot = Arc<tokio::sync::Mutex<Option<Arc<CachedIndex>>>>;

struct SlotEntry {
    last_used: Instant,
    slot: IndexSlot,
}

/// Short-lived file indexes shared by composer searches.
///
/// The path map and the cached indexes are both bounded. Each index also drops
/// its file list after the TTL without needing another search to trigger
/// cleanup, so a one-off search of a large repository does not set the
/// daemon's idle memory floor.
#[derive(Clone, Default)]
pub struct FileIndexCache {
    slots: Arc<tokio::sync::Mutex<HashMap<PathBuf, SlotEntry>>>,
}

impl FileIndexCache {
    async fn slot(&self, root: &Path) -> IndexSlot {
        let now = Instant::now();
        let mut slots = self.slots.lock().await;
        slots.retain(|_, entry| now.duration_since(entry.last_used) < INDEX_CACHE_TTL || Arc::strong_count(&entry.slot) > 1);
        if let Some(entry) = slots.get_mut(root) {
            entry.last_used = now;
            return Arc::clone(&entry.slot);
        }
        if slots.len() >= MAX_INDEX_SLOTS
            && let Some(oldest) = slots.iter().min_by_key(|(_, entry)| entry.last_used).map(|(path, _)| path.clone())
        {
            slots.remove(&oldest);
        }
        let slot = Arc::new(tokio::sync::Mutex::new(None));
        slots.insert(root.to_path_buf(), SlotEntry { last_used: now, slot: Arc::clone(&slot) });
        slot
    }

    /// Relative paths of files under `root`.
    pub async fn list(&self, root: &Path) -> Result<Arc<Vec<String>>> {
        Ok(Arc::clone(&self.index(root).await?.files))
    }

    async fn index(&self, root: &Path) -> Result<Arc<CachedIndex>> {
        let slot = self.slot(root).await;
        let mut cached = slot.lock().await;
        if let Some(index) = cached.as_ref()
            && index.loaded_at.elapsed() < INDEX_CACHE_TTL
        {
            return Ok(Arc::clone(index));
        }

        let files = Arc::new(list_uncached(root).await?);
        let loaded_at = Instant::now();
        let index = Arc::new(CachedIndex { loaded_at, files, folders: Default::default() });
        *cached = Some(Arc::clone(&index));
        drop(cached);

        // Expire the payload even if this repository is never searched again.
        // A later refresh changes `loaded_at`, so an older cleanup task cannot
        // discard the newer index.
        // Do not keep an LRU-evicted slot alive until the timer fires.
        let expiring = Arc::downgrade(&slot);
        tokio::spawn(async move {
            tokio::time::sleep(INDEX_CACHE_TTL).await;
            if let Some(slot) = expiring.upgrade() {
                Self::expire(&slot, loaded_at).await;
            }
        });
        Ok(index)
    }

    async fn expire(slot: &IndexSlot, loaded_at: Instant) {
        let mut cached = slot.lock().await;
        if cached.as_ref().is_some_and(|index| index.loaded_at == loaded_at) {
            *cached = None;
        }
    }
}

struct CachedListing {
    loaded_at: Instant,
    entries: Arc<Vec<koko_protocol::methods::FileEntry>>,
}

type ListingSlot = Arc<tokio::sync::Mutex<Option<CachedListing>>>;

struct ListingSlotEntry {
    last_used: Instant,
    slot: ListingSlot,
}

/// Short-lived directory listings for the composer directory picker and the
/// file explorer, keyed by workspace root and directory. Bounded across all
/// workspaces (least recently used evicted first; eviction only causes a
/// re-read), each entry expires at read time after [`INDEX_CACHE_TTL`], and
/// concurrent reads of one directory share a single load through its slot.
/// A cached listing is never delivered as stored: path, type, and ancestor
/// listing permission are re-checked first (see `deliverable_entries`).
#[derive(Clone, Default)]
pub struct DirListingCache {
    slots: Arc<tokio::sync::Mutex<HashMap<(PathBuf, String), ListingSlotEntry>>>,
}

impl DirListingCache {
    async fn slot(&self, root: &Path, rel: &str) -> ListingSlot {
        let now = Instant::now();
        let mut slots = self.slots.lock().await;
        slots.retain(|_, entry| now.duration_since(entry.last_used) < INDEX_CACHE_TTL || Arc::strong_count(&entry.slot) > 1);
        let key = (root.to_path_buf(), rel.to_string());
        if let Some(entry) = slots.get_mut(&key) {
            entry.last_used = now;
            return Arc::clone(&entry.slot);
        }
        if slots.len() >= MAX_DIR_SLOTS
            && let Some(oldest) = slots.iter().min_by_key(|(_, entry)| entry.last_used).map(|(key, _)| key.clone())
        {
            slots.remove(&oldest);
        }
        let slot = Arc::new(tokio::sync::Mutex::new(None));
        slots.insert(key, ListingSlotEntry { last_used: now, slot: Arc::clone(&slot) });
        slot
    }

    /// One directory of `root`, from cache while fresh, re-checked on delivery.
    pub async fn list(&self, root: &Path, rel: &str) -> Result<Vec<koko_protocol::methods::FileEntry>> {
        let rel = rel.trim_matches('/');
        let slot = self.slot(root, rel).await;
        // Holding the slot across the load shares one in-flight read between
        // concurrent callers of the same directory; later callers then hit
        // the fresh entry instead of re-reading.
        let mut cached = slot.lock().await;
        let entries = match cached.as_ref() {
            Some(listing) if listing.loaded_at.elapsed() < INDEX_CACHE_TTL => Arc::clone(&listing.entries),
            _ => {
                let loaded = Arc::new(list_dir(root, rel).await?);
                if loaded.len() <= MAX_CACHED_DIR_ENTRIES {
                    let loaded_at = Instant::now();
                    *cached = Some(CachedListing { loaded_at, entries: Arc::clone(&loaded) });
                    let expiring = Arc::downgrade(&slot);
                    tokio::spawn(async move {
                        tokio::time::sleep(INDEX_CACHE_TTL).await;
                        if let Some(slot) = expiring.upgrade() {
                            let mut cached = slot.lock().await;
                            if cached.as_ref().is_some_and(|listing| listing.loaded_at == loaded_at) {
                                *cached = None;
                            }
                        }
                    });
                } else {
                    *cached = None;
                }
                loaded
            }
        };
        drop(cached);
        let (root, rel) = (root.to_path_buf(), rel.to_string());
        tokio::task::spawn_blocking(move || deliverable_entries(&root, &rel, &entries)).await?
    }
}

/// Whether `dir` may still be listed: read plus execute, judged now rather
/// than when a cached listing was taken.
fn listing_allowed(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else { return false };
        // SAFETY: `c_path` is a valid NUL-terminated string for the call.
        unsafe { libc::access(c_path.as_ptr(), libc::R_OK | libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        // Opening the directory for listing is the permission probe; the
        // entries themselves come from the cache.
        std::fs::read_dir(dir).is_ok()
    }
}

/// The entries of a (possibly cached) listing that may be delivered now: the
/// directory still resolves inside the workspace, passes refusal, and may be
/// listed, and every entry still has its path, type, and permission. A
/// directory whose listing permission was revoked fails here even while its
/// cached listing exists.
fn deliverable_entries(
    root: &Path,
    rel: &str,
    entries: &[koko_protocol::methods::FileEntry],
) -> Result<Vec<koko_protocol::methods::FileEntry>> {
    use koko_protocol::methods::FileEntryKind;
    let canon_root = std::fs::canonicalize(root)?;
    let dir = resolve(root, rel)?;
    let canon_dir = std::fs::canonicalize(&dir)?;
    verify_path_refusal(Some(&canon_root), &canon_dir, true)?;
    anyhow::ensure!(canon_dir.is_dir(), "not a directory");
    // Ancestor listing permission, from the workspace root down to the
    // directory itself.
    let mut ancestor = canon_root.clone();
    anyhow::ensure!(listing_allowed(&ancestor), "This folder can no longer be listed. Check its permissions and try again.");
    if let Ok(below) = canon_dir.strip_prefix(&canon_root) {
        for part in below.components() {
            ancestor.push(part.as_os_str());
            anyhow::ensure!(listing_allowed(&ancestor), "This folder can no longer be listed. Check its permissions and try again.");
        }
    }
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let parts: Vec<&str> = entry.path.split('/').collect();
        if refusal(&parts).is_some()
            || (entry.name.starts_with('.') && !HIDDEN_ALLOWED.contains(&entry.name.as_str()))
            || (entry.kind == FileEntryKind::Directory && SKIP_DIRS.contains(&entry.name.as_str()))
        {
            continue;
        }
        let path = root.join(&entry.path);
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        let (is_dir, size, changed) = if meta.file_type().is_symlink() {
            let Ok(canon) = std::fs::canonicalize(&path) else { continue };
            if verify_path_refusal(Some(&canon_root), &canon, true).is_err() {
                continue;
            }
            let Ok(target) = std::fs::metadata(&canon) else { continue };
            (target.is_dir(), target.len(), modified_at(&target))
        } else {
            (meta.is_dir(), meta.len(), modified_at(&meta))
        };
        if is_dir != (entry.kind == FileEntryKind::Directory) || (!is_dir && !meta.is_file() && !meta.file_type().is_symlink()) {
            continue;
        }
        let mut entry = entry.clone();
        entry.size = if is_dir { None } else { Some(size) };
        entry.modified_at = changed;
        out.push(entry);
    }
    Ok(out)
}

/// One live mention search per composer panel. A new search for the same
/// connection and panel cancels the previous one; other panels and other
/// connections are independent. The registry is bounded and a guard removes
/// its own entry when the search ends, never a newer search's.
type LivePanelSearches = HashMap<(uuid::Uuid, String), (u64, Instant, tokio_util::sync::CancellationToken)>;

#[derive(Clone, Default)]
pub struct PanelSearches {
    live: Arc<std::sync::Mutex<LivePanelSearches>>,
    next: Arc<std::sync::atomic::AtomicU64>,
}

pub struct PanelSearch {
    searches: PanelSearches,
    key: (uuid::Uuid, String),
    generation: u64,
    token: tokio_util::sync::CancellationToken,
}

impl PanelSearches {
    pub fn begin(&self, connection: uuid::Uuid, panel: &str) -> PanelSearch {
        let generation = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let token = tokio_util::sync::CancellationToken::new();
        let key = (connection, panel.to_string());
        let mut live = self.live.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, _, previous)) = live.insert(key.clone(), (generation, Instant::now(), token.clone())) {
            previous.cancel();
        } else if live.len() > MAX_PANEL_SEARCHES
            && let Some(oldest) = live.iter().min_by_key(|(_, (_, started, _))| *started).map(|(key, _)| key.clone())
            && oldest != key
            && let Some((_, _, evicted)) = live.remove(&oldest)
        {
            evicted.cancel();
        }
        PanelSearch { searches: self.clone(), key, generation, token }
    }
}

impl PanelSearch {
    pub fn token(&self) -> &tokio_util::sync::CancellationToken {
        &self.token
    }
}

impl Drop for PanelSearch {
    fn drop(&mut self) {
        let mut live = self.searches.live.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if live.get(&self.key).is_some_and(|(generation, _, _)| *generation == self.generation) {
            live.remove(&self.key);
        }
    }
}

async fn list_uncached(root: &Path) -> Result<Vec<String>> {
    if let Some(mut files) = git_files(root).await {
        // A repository folder that holds other repositories (a group folder that
        // is itself a member) lists each nested one as `name/`: list its files too.
        let nested: Vec<String> =
            files.iter().filter(|f| f.ends_with('/') && root.join(f.trim_end_matches('/')).join(".git").exists()).cloned().collect();
        files.retain(|f| !f.ends_with('/'));
        for repo in nested {
            add_nested(&mut files, root, repo.trim_end_matches('/')).await;
        }
        files.truncate(MAX_FILES);
        return Ok(files);
    }
    let walk_root = root.to_path_buf();
    let (mut files, repos) = tokio::task::spawn_blocking(move || walk(&walk_root)).await?;
    // A folder of repositories (a group project): each one's own ignores apply.
    for repo in repos {
        if files.len() >= MAX_FILES {
            break;
        }
        add_nested(&mut files, root, &repo).await;
    }
    files.sort();
    files.truncate(MAX_FILES);
    Ok(files)
}

/// `git ls-files` of a repository, or `None` when `dir` is not one.
async fn git_files(dir: &Path) -> Option<Vec<String>> {
    let mut command = koko_git::git_command().ok()?;
    koko_git::scrub_git_env(&mut command);
    let out = command
        .args(["-C"])
        .arg(dir)
        .args(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
        // A superseded mention search drops this future; its subprocess goes too.
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    out.status
        .success()
        .then(|| out.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).to_string()).collect())
}

/// Add the files of the repository at `rel` (a '/'-separated path under `root`), prefixed.
async fn add_nested(files: &mut Vec<String>, root: &Path, rel: &str) {
    let dir = rel.split('/').fold(root.to_path_buf(), |dir, part| dir.join(part));
    let Some(nested) = git_files(&dir).await else { return };
    let room = MAX_FILES.saturating_sub(files.len());
    files.extend(nested.into_iter().filter(|f| !f.ends_with('/')).take(room).map(|f| format!("{rel}/{f}")));
}

/// Files under a folder that is not a repository, and the repositories inside
/// it ('/'-separated, relative), which are listed with git instead of walked.
fn walk(root: &Path) -> (Vec<String>, Vec<String>) {
    let mut out = Vec::new();
    let mut repos = Vec::new();
    // Directory links are followed only inside the root and only once per
    // real folder: a link back to an ancestor would otherwise walk the same
    // tree forever (or flood the index with copies of it), and a link out
    // of the root would enumerate files search can never deliver.
    let canon_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut visited = std::collections::HashSet::from([canon_root.clone()]);
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                    continue;
                }
                let Ok(canon) = std::fs::canonicalize(&path) else { continue };
                if !canon.starts_with(&canon_root) || !visited.insert(canon) {
                    continue;
                }
                if path.join(".git").exists()
                    && let Ok(rel) = path.strip_prefix(root)
                {
                    repos.push(rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"));
                } else {
                    stack.push(path);
                }
            } else if let Ok(rel) = path.strip_prefix(root) {
                out.push(relative_wire_path(rel));
                if out.len() >= MAX_FILES {
                    return (out, repos);
                }
            }
        }
    }
    out.sort();
    repos.sort();
    (out, repos)
}

/// Search key: case-folded and Unicode-normalized, so a name stored composed
/// matches a query typed decomposed (and back). Only the key is normalized;
/// results keep their original paths, and look-alike collisions stay separate.
fn search_key(text: &str, key: &mut String) {
    use unicode_normalization::UnicodeNormalization;
    key.clear();
    if text.is_ascii() {
        key.push_str(text);
        key.make_ascii_lowercase();
    } else {
        key.extend(text.to_lowercase().nfc());
    }
}

/// Score paths against a query across the full candidate set, then apply the
/// cap: exact file name, then file-name prefix, then file-name contains, then
/// a subsequence match on the whole path. Shorter paths win ties, so an exact
/// match is never crowded out by weaker matches beyond the cap.
#[cfg(test)]
pub fn rank(files: &[String], query: &str, limit: usize) -> Vec<String> {
    rank_refs(files, query).into_iter().take(limit).map(str::to_string).collect()
}

/// Every match, best first, borrowed: delivery checks walk this until the
/// limit is filled with paths that may still be shown.
fn rank_refs<'a>(files: &'a [String], query: &str) -> Vec<&'a str> {
    let mut key = String::new();
    search_key(query.trim(), &mut key);
    let query = key.as_str();
    let mut lower = String::new();
    let mut scored: Vec<(u32, usize, &str)> = files
        .iter()
        .filter_map(|path| {
            if query.is_empty() {
                return Some((1, path.len(), path.as_str()));
            }
            search_key(path, &mut lower);
            let name = lower.rsplit('/').next().unwrap_or(&lower);
            let score = if name == query {
                5
            } else if name.starts_with(query) {
                4
            } else if name.contains(query) {
                3
            } else if lower.contains(query) {
                2
            } else if is_subsequence(query, &lower) {
                1
            } else {
                return None;
            };
            Some((score, path.len(), path.as_str()))
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(b.2)));
    scored.into_iter().map(|(_, _, path)| path).collect()
}

/// Every folder the indexed files sit in, each ancestor once, ranked like
/// files: the searchable half of folder mentions. Empty folders have no
/// indexed file, so the composer's directory picker (which lists one
/// directory at a time) is how those are reached.
#[cfg(test)]
pub fn rank_folders(files: &[String], query: &str, limit: usize) -> Vec<String> {
    rank(&folder_candidates(files), query, limit)
}

/// Every folder the indexed files sit in, each ancestor once.
fn folder_candidates(files: &[String]) -> Vec<String> {
    let mut folders: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for file in files {
        let mut dir = file.as_str();
        while let Some((parent, _)) = dir.rsplit_once('/') {
            if parent.is_empty() {
                break;
            }
            if seen.insert(parent) {
                folders.push(parent.to_string());
            }
            dir = parent;
        }
    }
    folders
}

/// Whether one searched path may be delivered now: its path passes refusal,
/// it still exists with the searched type inside the workspace (a symlink
/// target included), and every ancestor directory may still be listed. The
/// index behind a search is cached for up to [`INDEX_CACHE_TTL`]; this check
/// is what keeps that cache from widening access.
async fn deliverable_path(canon_root: &Path, rel: &str, want_dir: bool) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || *part == ".." || *part == ".") || refusal(&parts).is_some() {
        return false;
    }
    let mut ancestor = canon_root.to_path_buf();
    if !listing_allowed(&ancestor) {
        return false;
    }
    for part in &parts[..parts.len() - 1] {
        ancestor.push(part);
        if !listing_allowed(&ancestor) {
            return false;
        }
    }
    let path = canon_root.join(rel);
    let Ok(meta) = tokio::fs::symlink_metadata(&path).await else { return false };
    if meta.file_type().is_symlink() {
        let Ok(canon) = tokio::fs::canonicalize(&path).await else { return false };
        if verify_path_refusal(Some(canon_root), &canon, true).is_err() {
            return false;
        }
        return tokio::fs::metadata(&canon).await.is_ok_and(|target| target.is_dir() == want_dir && (want_dir || target.is_file()));
    }
    meta.is_dir() == want_dir && (want_dir || meta.is_file())
}

/// Mention search over the cached workspace index, with every delivered file
/// and folder re-checked against the live filesystem. Matches that no longer
/// pass are skipped and the next matches fill the limit, so a revoked or
/// deleted top match neither appears nor crowds out the rest.
pub async fn search(indexes: &FileIndexCache, root: &Path, query: &str, limit: usize) -> Result<(Vec<String>, Vec<String>, u32)> {
    let index = indexes.index(root).await?;
    let total = index.files.len() as u32;
    let canon_root = tokio::fs::canonicalize(root).await?;
    let mut found_files = Vec::new();
    for path in rank_refs(&index.files, query) {
        if found_files.len() >= limit {
            break;
        }
        if deliverable_path(&canon_root, path, false).await {
            found_files.push(path.to_string());
        }
    }
    let folders = index.folders.get_or_init(|| folder_candidates(&index.files));
    let mut found_folders = Vec::new();
    for path in rank_refs(folders, query) {
        if found_folders.len() >= limit {
            break;
        }
        if deliverable_path(&canon_root, path, true).await {
            found_folders.push(path.to_string());
        }
    }
    Ok((found_files, found_folders, total))
}

/// Content search caps: one batch never scans more than this many files,
/// returns more than this many matches, reads a file over the size cap, or
/// runs past the time budget. The cursor resumes where the batch stopped.
const MAX_CONTENT_FILES_PER_BATCH: usize = 2_000;
const MAX_CONTENT_MATCHES_PER_BATCH: usize = 500;
const MAX_CONTENT_FILE_BYTES: u64 = 1024 * 1024;
const CONTENT_BATCH_BUDGET: Duration = Duration::from_millis(250);
const MAX_CONTENT_LINE_CHARS: usize = 240;

/// Literal content search over the same index `search` ranks, so ignore rules
/// apply the same way. Streams in capped batches through `cursor`
/// ("file:line" into the index); stopping is not asking for the next batch.
/// Refused paths (`.env`, credential folders, `.git`) are never read, even
/// when the index lists them.
pub async fn search_content(
    indexes: &FileIndexCache,
    root: &Path,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    limit: usize,
    cursor: Option<&str>,
) -> Result<koko_protocol::methods::FilesSearchContentResult> {
    let query = query.trim();
    anyhow::ensure!(!query.is_empty(), "Type something to search for.");
    anyhow::ensure!(query.chars().count() <= 512, "That search is too long. Keep it under 512 characters.");
    let (start_file, start_line) = match cursor {
        Some(cursor) => {
            let (file, line) =
                cursor.split_once(':').ok_or_else(|| anyhow::anyhow!("That search cursor is not valid. Start the search again."))?;
            (
                file.parse::<usize>().map_err(|_| anyhow::anyhow!("That search cursor is not valid. Start the search again."))?,
                line.parse::<usize>().map_err(|_| anyhow::anyhow!("That search cursor is not valid. Start the search again."))?,
            )
        }
        None => (0, 0),
    };
    let files = indexes.list(root).await?;
    let total_files = files.len() as u32;
    let limit = limit.clamp(1, MAX_CONTENT_MATCHES_PER_BATCH);
    let window: Vec<String> = files.iter().skip(start_file).take(MAX_CONTENT_FILES_PER_BATCH).cloned().collect();
    let root = root.to_path_buf();
    let query = query.to_string();
    let (matches, scanned, resume_line, skipped_binary, skipped_large) =
        tokio::task::spawn_blocking(move || scan_content(&root, &window, start_line, &query, case_sensitive, whole_word, limit)).await?;
    let next_file = start_file + scanned;
    let next_cursor = if let Some(resume_line) = resume_line {
        Some(format!("{}:{resume_line}", next_file - 1))
    } else if next_file < files.len() {
        Some(format!("{next_file}:0"))
    } else {
        None
    };
    Ok(koko_protocol::methods::FilesSearchContentResult { matches, next_cursor, total_files, skipped_binary, skipped_large })
}

/// One batch of the scan. Returns the matches, how many files were entered,
/// the line to resume at inside the last entered file (absent when it finished),
/// and the skipped counts.
fn scan_content(
    root: &Path,
    window: &[String],
    start_line: usize,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    limit: usize,
) -> (Vec<koko_protocol::methods::FileContentMatch>, usize, Option<usize>, u32, u32) {
    use std::io::Read;
    let started = Instant::now();
    let mut matches = Vec::new();
    let mut skipped_binary = 0;
    let mut skipped_large = 0;
    for (index, rel) in window.iter().enumerate() {
        if index > 0 && (matches.len() >= limit || started.elapsed() >= CONTENT_BATCH_BUDGET) {
            return (matches, index, None, skipped_binary, skipped_large);
        }
        let first_line = if index == 0 { start_line } else { 0 };
        // Refused, missing, or escaping paths are skipped without a word:
        // the index can list a tracked `.env`, and its contents stay closed.
        let Ok(path) = resolve(root, rel) else { continue };
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_CONTENT_FILE_BYTES {
            if first_line == 0 {
                skipped_large += 1;
            }
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else { continue };
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        if file.take(MAX_CONTENT_FILE_BYTES + 1).read_to_end(&mut bytes).is_err() {
            continue;
        }
        if bytes.len() as u64 > MAX_CONTENT_FILE_BYTES {
            if first_line == 0 {
                skipped_large += 1;
            }
            continue;
        }
        if bytes[..bytes.len().min(8192)].contains(&0) {
            if first_line == 0 {
                skipped_binary += 1;
            }
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (line_index, line) in text.lines().enumerate().skip(first_line) {
            if matches.len() >= limit {
                return (matches, index + 1, Some(line_index), skipped_binary, skipped_large);
            }
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Some((start, end)) = find_match(line, query, case_sensitive, whole_word) {
                matches.push(content_match(rel, line_index as u32 + 1, line, start, end));
            }
        }
    }
    (matches, window.len(), None, skipped_binary, skipped_large)
}

/// First match of `query` in `line` as byte offsets into `line`.
fn find_match(line: &str, query: &str, case_sensitive: bool, whole_word: bool) -> Option<(usize, usize)> {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    if case_sensitive {
        let mut from = 0;
        while let Some(found) = line[from..].find(query) {
            let (start, end) = (from + found, from + found + query.len());
            let before_ok = line[..start].chars().next_back().is_none_or(|c| !word(c));
            let after_ok = line[end..].chars().next().is_none_or(|c| !word(c));
            if !whole_word || (before_ok && after_ok) {
                return Some((start, end));
            }
            from = start + line[start..].chars().next().map_or(1, char::len_utf8);
        }
        return None;
    }
    // Case-folded search; offsets map back by character count, which holds
    // unless folding changes a character count (rare, and then the highlight
    // may sit a character off rather than the match being missed).
    let haystack = line.to_lowercase();
    let needle = query.to_lowercase();
    let mut from = 0;
    while let Some(found) = haystack[from..].find(&needle) {
        let (start, end) = (from + found, from + found + needle.len());
        let before_ok = haystack[..start].chars().next_back().is_none_or(|c| !word(c));
        let after_ok = haystack[end..].chars().next().is_none_or(|c| !word(c));
        if !whole_word || (before_ok && after_ok) {
            let byte_at = |folded: usize| {
                let chars = haystack[..folded].chars().count();
                line.char_indices().nth(chars).map_or(line.len(), |(byte, _)| byte)
            };
            return Some((byte_at(start), byte_at(end)));
        }
        from = start + haystack[start..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// A match with its line clipped around it; offsets are UTF-16 code units.
fn content_match(path: &str, line: u32, text: &str, start: usize, end: usize) -> koko_protocol::methods::FileContentMatch {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let (mut shown, mut shown_start, mut shown_end) = (text.to_string(), start, end);
    if chars.len() > MAX_CONTENT_LINE_CHARS {
        let match_char = chars.iter().take_while(|(byte, _)| *byte < start).count();
        let from = match_char.saturating_sub(80).min(chars.len() - MAX_CONTENT_LINE_CHARS);
        let from_byte = chars[from].0;
        let to_byte = chars.get(from + MAX_CONTENT_LINE_CHARS).map_or(text.len(), |(byte, _)| *byte);
        shown = format!("{}{}{}", if from > 0 { "…" } else { "" }, &text[from_byte..to_byte], if to_byte < text.len() { "…" } else { "" });
        let shift = if from > 0 { "…".len() } else { 0 };
        // A match longer than the clip window ends past it; clamp to the
        // window so the offsets stay inside `shown`.
        shown_start = (start - from_byte + shift).min(shown.len());
        shown_end = (end - from_byte + shift).min(shown.len());
    }
    let utf16 = |byte: usize| shown[..byte].encode_utf16().count() as u32;
    koko_protocol::methods::FileContentMatch {
        path: path.to_string(),
        line,
        match_start: utf16(shown_start),
        match_end: utf16(shown_end),
        text: shown,
    }
}

pub(crate) fn relative_wire_path(path: &Path) -> String {
    path.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}

/// Resolve a file or folder someone named: a file tab, a chat link, an agent's
/// read. Anything inside the project opens, dot-folders such as
/// `.koko-artifacts/` and `.screenshots/` and generated folders included,
/// except what [`refusal`] keeps closed. The canonical path must stay inside
/// the canonical root and pass the same check, so a symlink cannot reach
/// `.git` or `.env` either, and the verified canonical path is returned so later
/// handle opens never re-traverse unverified links.
pub(crate) fn resolve(root: &Path, rel: &str) -> Result<std::path::PathBuf> {
    let rel = rel.trim_matches('/');
    let mut path = root.to_path_buf();
    let parts: Vec<&str> = rel.split('/').filter(|p| !p.is_empty()).collect();
    for part in &parts {
        if *part == ".." || *part == "." || part.contains('\\') {
            anyhow::bail!("Use the path from the workspace root, without `.`, `..` or backslashes.");
        }
        path.push(part);
    }
    if let Some(reason) = refusal(&parts) {
        anyhow::bail!(reason);
    }
    let canon_root = std::fs::canonicalize(root)?;
    let canon = std::fs::canonicalize(&path)
        .map_err(|_| anyhow::anyhow!("{rel} does not exist. Check the path or ask the agent to recreate it."))?;
    let real = canon.strip_prefix(&canon_root).map_err(|_| anyhow::anyhow!(OUTSIDE))?;
    let real: Vec<String> = real.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect();
    if let Some(reason) = refusal(&real.iter().map(String::as_str).collect::<Vec<_>>()) {
        anyhow::bail!(reason);
    }
    Ok(canon)
}

#[cfg(unix)]
fn c_component(part: &std::ffi::OsStr) -> Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(part.as_bytes()).map_err(|_| anyhow::anyhow!("Invalid NUL byte in path component."))
}

#[cfg(unix)]
fn openat_fd(
    dir_fd: Option<std::os::fd::RawFd>,
    name: &std::ffi::OsStr,
    flags: libc::c_int,
    mode: libc::mode_t,
) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;
    let c_name = c_component(name).map_err(std::io::Error::other)?;
    // SAFETY: `c_name` is a valid NUL-terminated string; when `dir_fd` is `None`, `AT_FDCWD` is valid.
    let raw = unsafe {
        match dir_fd {
            Some(dfd) => libc::openat(dfd, c_name.as_ptr(), flags, mode as libc::c_uint),
            None => libc::open(c_name.as_ptr(), flags, mode as libc::c_uint),
        }
    };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `raw` is a freshly opened owned file descriptor from `open`/`openat`.
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) })
}

#[cfg(unix)]
fn openat_verified_regular(dir_fd: Option<std::os::fd::RawFd>, name: &std::ffi::OsStr) -> std::io::Result<std::fs::File> {
    use std::os::fd::AsRawFd;
    let fd = openat_fd(dir_fd, name, libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC, 0)?;
    let file = std::fs::File::from(fd);
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    let raw = file.as_raw_fd();
    // SAFETY: `raw` remains open while `file` is in scope; clears `O_NONBLOCK` after confirming regular file.
    let flags = unsafe { libc::fcntl(raw, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(raw, libc::F_SETFL, flags & !libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(file)
}

#[cfg(unix)]
fn walk_verified_unix(canon_base: &Path, rel_parts: &[std::ffi::OsString], leaf_is_dir: bool) -> Result<std::os::fd::OwnedFd> {
    use std::os::fd::AsRawFd;
    let dir_flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let mut current = openat_fd(None, canon_base.as_os_str(), dir_flags, 0)?;
    if rel_parts.is_empty() {
        anyhow::ensure!(leaf_is_dir, "not a file");
        return Ok(current);
    }
    for component in &rel_parts[..rel_parts.len() - 1] {
        current = openat_fd(Some(current.as_raw_fd()), component.as_os_str(), dir_flags, 0)?;
    }
    let leaf = rel_parts.last().expect("non-empty relative components");
    if leaf_is_dir {
        Ok(openat_fd(Some(current.as_raw_fd()), leaf.as_os_str(), dir_flags, 0)?)
    } else {
        Ok(openat_verified_regular(Some(current.as_raw_fd()), leaf.as_os_str())?.into())
    }
}

#[cfg(windows)]
pub(crate) fn handle_final_path(handle: std::os::windows::io::BorrowedHandle<'_>) -> Result<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW};

    let raw = handle.as_raw_handle();
    // SAFETY: `raw` is a borrowed OS file/directory handle alive for the call; null output queries required buffer size.
    let needed = unsafe { GetFinalPathNameByHandleW(raw, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED) };
    anyhow::ensure!(needed > 0, std::io::Error::last_os_error());
    let mut buf = vec![0u16; needed as usize];
    // SAFETY: `buf` is allocated to `needed` UTF-16 code units.
    let written = unsafe { GetFinalPathNameByHandleW(raw, buf.as_mut_ptr(), needed, FILE_NAME_NORMALIZED) };
    anyhow::ensure!(written > 0 && (written as usize) < buf.len(), std::io::Error::last_os_error());
    Ok(std::path::PathBuf::from(std::ffi::OsString::from_wide(&buf[..written as usize])))
}

fn verify_path_refusal(canon_root: Option<&Path>, final_path: &Path, check_refusal: bool) -> Result<()> {
    let checked = match canon_root {
        Some(root) => final_path.strip_prefix(root).map_err(|_| anyhow::anyhow!(OUTSIDE))?,
        None => final_path,
    };
    if check_refusal {
        let parts: Vec<String> = checked
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect();
        if let Some(reason) = refusal(&parts.iter().map(String::as_str).collect::<Vec<_>>()) {
            anyhow::bail!(reason);
        }
    }
    Ok(())
}

/// Open a regular file for reading and verify from the opened OS handle that it lives inside
/// `canon_root` (when `Some`) and passes `refusal`.
/// When `allowed_root` is `None`, `target` must already be canonical and is opened without
/// re-canonicalization or symlink traversal so a swap after prior authorization cannot redirect it.
pub(crate) fn open_verified_file(allowed_root: Option<&Path>, target: &Path, check_refusal: bool) -> Result<std::fs::File> {
    let canon_root = allowed_root.map(std::fs::canonicalize).transpose()?;
    let expected_target = match canon_root.as_deref() {
        Some(root) => {
            let canon_target = std::fs::canonicalize(target)?;
            verify_path_refusal(Some(root), &canon_target, check_refusal)?;
            canon_target
        }
        None => {
            anyhow::ensure!(target.is_absolute(), OUTSIDE);
            verify_path_refusal(None, target, check_refusal)?;
            target.to_path_buf()
        }
    };
    #[cfg(unix)]
    {
        let (base, rel_path) = match canon_root.as_deref() {
            Some(root) => (root, expected_target.strip_prefix(root).map_err(|_| anyhow::anyhow!(OUTSIDE))?),
            None => (Path::new("/"), expected_target.as_path()),
        };
        let parts: Vec<std::ffi::OsString> = rel_path
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(name) => Some(name.to_os_string()),
                _ => None,
            })
            .collect();
        let fd = walk_verified_unix(base, &parts, false)?;
        let file = std::fs::File::from(fd);
        anyhow::ensure!(file.metadata()?.is_file(), "not a file");
        Ok(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        let file = std::fs::OpenOptions::new().read(true).open(&expected_target)?;
        let final_path = handle_final_path(file.as_handle())?;
        if canon_root.is_none() {
            anyhow::ensure!(final_path == expected_target, OUTSIDE);
        }
        verify_path_refusal(canon_root.as_deref(), &final_path, check_refusal)?;
        anyhow::ensure!(file.metadata()?.is_file(), "not a file");
        Ok(file)
    }
    #[cfg(not(any(unix, windows)))]
    {
        if canon_root.is_none() {
            anyhow::ensure!(std::fs::symlink_metadata(&expected_target)?.file_type().is_file(), "not a file");
        }
        let file = std::fs::OpenOptions::new().read(true).open(&expected_target)?;
        anyhow::ensure!(file.metadata()?.is_file(), "not a file");
        Ok(file)
    }
}

pub(crate) fn open_verified_read(root: &Path, target: &Path) -> Result<std::fs::File> {
    open_verified_file(Some(root), target, true)
}

#[cfg(unix)]
type DirGuard = std::os::fd::OwnedFd;
#[cfg(windows)]
type DirGuard = std::fs::File;
#[cfg(not(any(unix, windows)))]
type DirGuard = ();

fn open_verified_dir(root: &Path, dir: &Path) -> Result<(PathBuf, PathBuf, DirGuard)> {
    let canon_root = std::fs::canonicalize(root)?;
    let canon_dir = std::fs::canonicalize(dir)?;
    verify_path_refusal(Some(&canon_root), &canon_dir, true)?;
    #[cfg(unix)]
    {
        let rel = canon_dir.strip_prefix(&canon_root).map_err(|_| anyhow::anyhow!(OUTSIDE))?;
        let parts: Vec<std::ffi::OsString> = rel
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(name) => Some(name.to_os_string()),
                _ => None,
            })
            .collect();
        let fd = walk_verified_unix(&canon_root, &parts, true)?;
        Ok((canon_root, canon_dir, fd))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsHandle;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        let handle = std::fs::OpenOptions::new().read(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(&canon_dir)?;
        let final_path = handle_final_path(handle.as_handle())?;
        anyhow::ensure!(final_path == canon_dir, OUTSIDE);
        verify_path_refusal(Some(&canon_root), &final_path, true)?;
        anyhow::ensure!(handle.metadata()?.is_dir(), "not a directory");
        Ok((canon_root, canon_dir, handle))
    }
    #[cfg(not(any(unix, windows)))]
    {
        anyhow::ensure!(canon_dir.is_dir(), "not a directory");
        Ok((canon_root, canon_dir, ()))
    }
}

pub(crate) const OUTSIDE: &str = "This path leads outside the project. Use a path inside the workspace.";

/// Folders that hold credentials rather than project files.
pub(crate) const CREDENTIAL_DIRS: &[&str] = &[".ssh", ".gnupg", ".aws"];

/// Why Koko will not open the file or folder at `parts` (relative to the
/// project root), whoever names it: the repository's own `.git`, credential
/// folders, and env files. `.env.example` and similar templates are meant to
/// be shared and stay open.
pub(crate) fn refusal(parts: &[&str]) -> Option<String> {
    for part in parts {
        let lower = part.to_ascii_lowercase();
        if lower == ".git" {
            return Some("Koko doesn't open files inside .git. Use git in a terminal to inspect the repository.".into());
        }
        if CREDENTIAL_DIRS.contains(&lower.as_str()) {
            return Some(format!("{part} holds credentials, so Koko doesn't open it. Open it in your own editor if you need it."));
        }
    }
    let name = parts.last()?;
    let lower = name.to_ascii_lowercase();
    let template = [".example", ".sample", ".template"].iter().any(|suffix| lower.ends_with(suffix));
    ((lower.starts_with(".env") || lower.ends_with(".env")) && !template).then(|| {
        format!(
            "{name} may hold secrets, so Koko doesn't open it. Open it in your own editor, or ask the agent for the variable names instead."
        )
    })
}

/// Generated output, which Koko opens but does not save into.
fn generated_folder<'a>(parts: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    parts.into_iter().find(|part| *part != ".git" && SKIP_DIRS.contains(part))
}

const HIDDEN_ALLOWED: &[&str] = &[".github", ".claude", ".env.example", ".gitignore", ".editorconfig", ".npmrc", ".nvmrc"];

/// The project root, or the workspace of one of the project's threads.
pub(crate) fn listing_root(
    project_id: koko_protocol::ProjectId,
    project_path: &str,
    thread: Option<(koko_protocol::ProjectId, &str)>,
) -> Result<PathBuf> {
    match thread {
        None => Ok(PathBuf::from(project_path)),
        Some((thread_project, _)) if thread_project != project_id => {
            anyhow::bail!("This conversation belongs to another project. Open the project's own conversation and try again.")
        }
        Some((_, cwd)) => Ok(PathBuf::from(cwd)),
    }
}

#[cfg(unix)]
fn list_verified_dir_entries(
    canon_root: &Path,
    canon_dir: &Path,
    rel: &str,
    dir_guard: &DirGuard,
) -> Result<Vec<koko_protocol::methods::FileEntry>> {
    use koko_protocol::methods::{FileEntry, FileEntryKind};
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    struct DirHandle(*mut libc::DIR);
    impl Drop for DirHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an open `DIR*` returned by `fdopendir`.
                unsafe { libc::closedir(self.0) };
            }
        }
    }

    // SAFETY: `dir_guard` is an open directory descriptor; `F_DUPFD_CLOEXEC` duplicates it for `fdopendir`.
    let dup_fd = unsafe { libc::fcntl(dir_guard.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    anyhow::ensure!(dup_fd >= 0, std::io::Error::last_os_error());
    // SAFETY: `dup_fd` is newly owned; if `fdopendir` returns null we close it immediately.
    let raw_dir = unsafe { libc::fdopendir(dup_fd) };
    if raw_dir.is_null() {
        let err = std::io::Error::last_os_error();
        // SAFETY: `fdopendir` failed so it did not take ownership of `dup_fd`.
        unsafe { libc::close(dup_fd) };
        return Err(err.into());
    }
    let dir_ptr = DirHandle(raw_dir);
    let mut out = Vec::new();
    loop {
        // SAFETY: `dir_ptr.0` is valid and synchronized inside `spawn_blocking`.
        let ent = unsafe { libc::readdir(dir_ptr.0) };
        if ent.is_null() {
            break;
        }
        // SAFETY: `d_name` in `dirent` returned by `readdir` is NUL-terminated.
        let c_raw = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
        let os_name = std::ffi::OsStr::from_bytes(c_raw.to_bytes());
        if os_name == "." || os_name == ".." {
            continue;
        }
        let name = os_name.to_string_lossy().to_string();
        if name.starts_with('.') && !HIDDEN_ALLOWED.contains(&name.as_str()) {
            continue;
        }
        if verify_path_refusal(Some(canon_root), &canon_dir.join(os_name), true).is_err() {
            continue;
        }
        // SAFETY: `dir_guard` is open and `c_raw` is a NUL-terminated entry name within it.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(dir_guard.as_raw_fd(), c_raw.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } < 0 {
            continue;
        }
        let mode_kind = st.st_mode & libc::S_IFMT;
        let (is_dir, size, changed) = if mode_kind == libc::S_IFLNK {
            let Ok(canon_entry) = std::fs::canonicalize(canon_dir.join(os_name)) else { continue };
            if !canon_entry.starts_with(canon_root) || verify_path_refusal(Some(canon_root), &canon_entry, true).is_err() {
                continue;
            }
            let Ok(rel_canon) = canon_entry.strip_prefix(canon_root) else { continue };
            let parts: Vec<std::ffi::OsString> = rel_canon
                .components()
                .filter_map(|part| match part {
                    std::path::Component::Normal(part_name) => Some(part_name.to_os_string()),
                    _ => None,
                })
                .collect();
            let dir_flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let Ok(mut cur) = openat_fd(None, canon_root.as_os_str(), dir_flags, 0) else { continue };
            let mut walk_ok = !parts.is_empty();
            if parts.len() > 1 {
                for comp in &parts[..parts.len() - 1] {
                    match openat_fd(Some(cur.as_raw_fd()), comp.as_os_str(), dir_flags, 0) {
                        Ok(next) => cur = next,
                        Err(_) => {
                            walk_ok = false;
                            break;
                        }
                    }
                }
            }
            if !walk_ok {
                continue;
            }
            let leaf = parts.last().expect("non-empty relative parts");
            let Ok(leaf_fd) = openat_fd(
                Some(cur.as_raw_fd()),
                leaf.as_os_str(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC,
                0,
            ) else {
                continue;
            };
            let Ok(meta) = std::fs::File::from(leaf_fd).metadata() else { continue };
            if !meta.is_dir() && !meta.is_file() {
                continue;
            }
            (meta.is_dir(), meta.len(), modified_at(&meta))
        } else if mode_kind == libc::S_IFDIR {
            (true, st.st_size as u64, chrono::DateTime::from_timestamp(st.st_mtime, st.st_mtime_nsec as u32))
        } else if mode_kind == libc::S_IFREG {
            (false, st.st_size as u64, chrono::DateTime::from_timestamp(st.st_mtime, st.st_mtime_nsec as u32))
        } else {
            continue;
        };
        if is_dir && SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        out.push(FileEntry {
            name,
            path,
            kind: if is_dir { FileEntryKind::Directory } else { FileEntryKind::File },
            size: if is_dir { None } else { Some(size) },
            modified_at: changed,
        });
    }
    Ok(out)
}

#[cfg(not(unix))]
fn list_verified_dir_entries(
    canon_root: &Path,
    canon_dir: &Path,
    rel: &str,
    _dir_guard: &DirGuard,
) -> Result<Vec<koko_protocol::methods::FileEntry>> {
    use koko_protocol::methods::{FileEntry, FileEntryKind};
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        anyhow::ensure!(handle_final_path(_dir_guard.as_handle())? == canon_dir, OUTSIDE);
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(canon_dir)? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && !HIDDEN_ALLOWED.contains(&name.as_str()) {
            continue;
        }
        let Ok(canon_entry) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        if !canon_entry.starts_with(canon_root) || verify_path_refusal(Some(canon_root), &canon_entry, true).is_err() {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&canon_entry) else {
            continue;
        };
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }
        if is_dir && SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        out.push(FileEntry {
            name,
            path,
            kind: if is_dir { FileEntryKind::Directory } else { FileEntryKind::File },
            size: if is_dir { None } else { Some(meta.len()) },
            modified_at: modified_at(&meta),
        });
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        anyhow::ensure!(handle_final_path(_dir_guard.as_handle())? == canon_dir, OUTSIDE);
    }
    Ok(out)
}

/// One level of a project directory: directories first, then files, by name.
pub async fn list_dir(root: &Path, rel: &str) -> Result<Vec<koko_protocol::methods::FileEntry>> {
    use koko_protocol::methods::{FileEntry, FileEntryKind};
    let root = root.to_path_buf();
    let rel = rel.trim_matches('/').to_string();
    let key = root.join(&rel).to_string_lossy().into_owned();
    let name = if rel.is_empty() { crate::read_gate::display_name(&root) } else { crate::read_gate::display_name(Path::new(&rel)) };
    crate::read_gate::blocking(&key, &name, move || -> Result<Vec<FileEntry>> {
        let dir = resolve(&root, &rel)?;
        let (canon_root, canon_dir, dir_guard) = open_verified_dir(&root, &dir)?;
        let mut out = list_verified_dir_entries(&canon_root, &canon_dir, &rel, &dir_guard)?;
        out.sort_by(|a, b| {
            let da = a.kind == FileEntryKind::Directory;
            let db = b.kind == FileEntryKind::Directory;
            db.cmp(&da).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(out)
    })
    .await
}

/// What a chat link or file reference names in a thread's workspace.
pub(crate) enum Reference {
    /// An openable file, relative to the workspace root.
    Found(String),
    /// A file that exists but lies outside the workspace, by its canonical path.
    Outside(std::path::PathBuf),
    /// A file inside the workspace that Koko keeps closed, and why.
    Refused(String),
    /// A relative path that more than one workspace file ends with.
    Ambiguous,
    Missing,
}

/// `path` without a trailing line location (`#L10`, `#L10-L20`, `#L10C2`, `:10`, `:10:5`), and the line it named.
pub fn split_location(path: &str) -> (&str, Option<u32>) {
    fn digits(text: &str) -> Option<u32> {
        (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
    }
    // `10`, `10C2`, `10-L20`, `10-20C3`: a line, then an optional column, then an optional end line.
    fn fragment(text: &str) -> Option<u32> {
        let (start, end) = match text.split_once('-') {
            Some((start, end)) => (start, Some(end.strip_prefix('L').unwrap_or(end))),
            None => (text, None),
        };
        let line =
            |part: &str| digits(part.split_once('C').map_or(part, |(line, column)| if digits(column).is_some() { line } else { "" }));
        let first = line(start)?;
        end.is_none_or(|end| line(end).is_some()).then_some(first)
    }
    if let Some(at) = path.rfind("#L")
        && let Some(line) = fragment(&path[at + 2..])
    {
        return (&path[..at], Some(line));
    }
    if let Some((rest, last)) = path.rsplit_once(':')
        && let Some(line) = digits(last)
    {
        // `file:10:5` names a column too.
        if let Some((file, middle)) = rest.rsplit_once(':')
            && let Some(line) = digits(middle)
        {
            return (file, Some(line));
        }
        return (rest, Some(line));
    }
    (path, None)
}

/// Resolve one reference against the workspace root. The root is the only base: a link is written for the reader of the
/// conversation, and the folder the agent's shell happened to be in (`cd apps/gpuix/src` in a turn) is not recorded
/// anywhere the daemon can see. A path that does not exist from the root still opens when exactly one workspace file ends
/// with it, which is how an agent's `sidebar/rows.tsx` (written from its shell folder) finds `apps/gpuix/src/sidebar/rows.tsx`.
pub(crate) async fn resolve_reference(
    indexes: &FileIndexCache,
    cwd: &Path,
    root: &Path,
    index: &mut Option<Arc<Vec<String>>>,
    path: &str,
) -> Result<Reference> {
    let path = path.trim();
    if path.is_empty() || path.contains('\0') || (cfg!(unix) && path.contains('\\')) {
        return Ok(Reference::Missing);
    }
    // A file really named `a:1` or `a#L1` wins over the location reading.
    let (clean, _) = split_location(path);
    for candidate in [path, clean] {
        if candidate.is_empty() {
            continue;
        }
        match existing_file(root, candidate).await {
            Some(Ok(found)) => return Ok(Reference::Found(found)),
            Some(Err(reason)) => return Ok(Reference::Refused(reason)),
            None => {}
        }
        if let Ok(canon) = tokio::fs::canonicalize(root.join(candidate)).await
            && canon.is_file()
            && !canon.starts_with(root)
        {
            return Ok(Reference::Outside(canon));
        }
    }
    if clean.is_empty() || clean.starts_with(['/', '\\']) || Path::new(clean).is_absolute() {
        return Ok(Reference::Missing);
    }
    if index.is_none() {
        *index = Some(indexes.list(cwd).await?);
    }
    let normalized = if cfg!(windows) { clean.replace('\\', "/") } else { clean.into() };
    let name = normalized.trim_start_matches("./");
    let suffix = format!("/{name}");
    let mut matches = index.as_ref().unwrap().iter().filter(|file| *file == name || file.ends_with(&suffix));
    Ok(match (matches.next(), matches.next()) {
        (Some(only), None) if resolve(root, only).is_ok_and(|path| path.is_file()) => Reference::Found(only.clone()),
        (Some(_), Some(_)) => Reference::Ambiguous,
        _ => Reference::Missing,
    })
}

/// Resolve chat links against the thread's workspace root (its worktree, when it has one). Canonical containment also
/// rejects symlinks escaping the workspace; the existing file browser policy still applies. `source` may carry a
/// `#L10` or `:10` location, which only the client uses.
#[cfg(test)]
pub async fn read_thread_file(
    indexes: &FileIndexCache,
    cwd: &Path,
    source: &str,
    max_bytes: u64,
    if_version: Option<&str>,
    outside: &crate::files_outside::OutsideAccess,
) -> Result<koko_protocol::methods::FilesReadResult> {
    read_thread_file_as(indexes, cwd, source, max_bytes, if_version, outside, None).await
}

/// `read_thread_file`, with a manual legacy-encoding override (`None` detects).
#[allow(clippy::too_many_arguments)]
pub async fn read_thread_file_as(
    indexes: &FileIndexCache,
    cwd: &Path,
    source: &str,
    max_bytes: u64,
    if_version: Option<&str>,
    outside: &crate::files_outside::OutsideAccess,
    encoding: Option<&str>,
) -> Result<koko_protocol::methods::FilesReadResult> {
    let root = tokio::fs::canonicalize(cwd).await?;
    match resolve_reference(indexes, cwd, &root, &mut None, source).await? {
        Reference::Found(relative) => {
            read_file_as(&root, &relative, max_bytes.clamp(1, MAX_WRITE_BYTES as u64), if_version, encoding).await
        }
        // A file the user allowed opens read-only; nothing else outside the workspace does.
        Reference::Outside(file) if outside.allows(&file) => {
            crate::files_outside::read_outside(&file, max_bytes.clamp(1, MAX_WRITE_BYTES as u64), if_version, outside, encoding).await
        }
        other => Err(reference_error(other)),
    }
}

/// Why a reference does not open.
pub(crate) fn reference_error(reference: Reference) -> anyhow::Error {
    match reference {
        Reference::Found(_) | Reference::Missing => anyhow::anyhow!("File not found. Check the path or ask the agent to recreate it."),
        Reference::Outside(_) => {
            anyhow::anyhow!("This file is outside the conversation's workspace. Ask the agent to copy it into the workspace.")
        }
        Reference::Refused(reason) => anyhow::anyhow!(reason),
        Reference::Ambiguous => anyhow::anyhow!("Several files match this path. Ask the agent for the path from the workspace root."),
    }
}

/// `source` (relative to the thread cwd or absolute inside it) as a path
/// relative to the canonical cwd. Canonical containment rejects symlinks that
/// escape the workspace. Writes use this exact form only: a tab saves the root-relative
/// path `threads.files.resolve` gave it, never a suffix match.
async fn thread_relative(root: &Path, source: &str) -> Result<(std::path::PathBuf, String)> {
    let root = tokio::fs::canonicalize(root).await?;
    let candidate = root.join(source);
    let path = tokio::fs::canonicalize(candidate)
        .await
        .map_err(|_| anyhow::anyhow!("File not found. Check the path or ask the agent to recreate it."))?;
    let relative =
        relative_wire_path(path.strip_prefix(&root).map_err(|_| {
            anyhow::anyhow!("This file is outside the conversation's workspace. Ask the agent to copy it into the workspace.")
        })?);
    Ok((root, relative))
}

/// Save an existing file of a conversation workspace; see `write_file`.
#[cfg(test)]
pub async fn write_thread_file(
    root: &Path,
    source: &str,
    content: String,
    expected_version: Option<&str>,
) -> Result<koko_protocol::methods::FilesWriteResult> {
    write_thread_file_as(root, source, content, expected_version, None, false).await
}

/// `write_thread_file`, preserving `encoding` (or converting to UTF-8 when
/// the user explicitly chose that after an unrepresentable character).
pub async fn write_thread_file_as(
    root: &Path,
    source: &str,
    content: String,
    expected_version: Option<&str>,
    encoding: Option<&str>,
    convert_to_utf8: bool,
) -> Result<koko_protocol::methods::FilesWriteResult> {
    let (root, relative) = thread_relative(root, source).await?;
    write_file_as(&root, &relative, content, expected_version, encoding, convert_to_utf8).await
}

/// Most paths one `threads.files.resolve` call may ask about.
pub const MAX_RESOLVE_PATHS: usize = 200;

/// Which of an answer's file references name a file `read_thread_file` can
/// open, as paths relative to the thread cwd. A path that exists under the cwd
/// (or an absolute one inside it) resolves to itself; otherwise a relative
/// path or bare file name resolves when exactly one indexed file ends with it.
pub async fn resolve_thread_files(indexes: &FileIndexCache, cwd: &Path, paths: &[String]) -> Result<Vec<Option<String>>> {
    let root = tokio::fs::canonicalize(cwd).await?;
    let mut index = None;
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        out.push(match resolve_reference(indexes, cwd, &root, &mut index, path).await? {
            Reference::Found(found) => Some(found),
            _ => None,
        });
    }
    Ok(out)
}

/// `path` under `root` (canonical) when it is a file inside it: its relative
/// path when it opens, or why it is refused.
async fn existing_file(root: &Path, path: &str) -> Option<Result<String, String>> {
    let canon = tokio::fs::canonicalize(root.join(path)).await.ok()?;
    let relative = relative_wire_path(canon.strip_prefix(root).ok()?);
    canon.is_file().then(|| resolve(root, &relative).map(|_| relative).map_err(|error| error.to_string()))
}

/// Largest file a client may save (the editor's syntax limit).
pub const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;

/// An opaque on-disk version: modification time (ns), size and, on Unix, the inode and change time. Cheap to read. Timestamps
/// can be coarse (a same-length save within one clock tick keeps both), so the inode is what makes an atomic replace always
/// change it, and the change time catches in-place writes that restore the old modification time.
pub(crate) fn file_version(meta: &std::fs::Metadata) -> String {
    let modified =
        meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_nanos()).unwrap_or(0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{modified:x}-{:x}-{:x}-{:x}.{:x}", meta.len(), meta.ino(), meta.ctime(), meta.ctime_nsec())
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        format!("{modified:x}-{:x}-{:x}-{:x}", meta.len(), meta.creation_time(), meta.last_write_time())
    }
    #[cfg(not(any(unix, windows)))]
    format!("{modified:x}-{:x}", meta.len())
}

/// Read up to `max_bytes` from an already-opened, verified regular file handle.
pub(crate) fn read_verified_handle(
    mut file: std::fs::File,
    max_bytes: u64,
    if_version: Option<&str>,
    read_only: bool,
    forced_encoding: Option<&str>,
    list_archive: bool,
) -> Result<koko_protocol::methods::FilesReadResult> {
    use std::io::Read;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "not a file");
    let size = meta.len();
    let version = file_version(&meta);
    if if_version == Some(version.as_str()) {
        return Ok(koko_protocol::methods::FilesReadResult {
            content: String::new(),
            encoding: None,
            truncated: false,
            binary: false,
            size,
            version: Some(version),
            unchanged: true,
            read_only,
            archive: None,
        });
    }
    let mut buf = Vec::with_capacity(size.min(max_bytes) as usize);
    file.by_ref().take(max_bytes).read_to_end(&mut buf)?;
    let probe = &buf[..buf.len().min(8192)];
    let binary = probe.contains(&0);
    let truncated = size > max_bytes;
    // Binary detection is unchanged and runs first; only non-UTF-8 text
    // reaches the legacy detector, on a bounded sample (#167).
    // Only the containers the pane lists pay for the directory read; every
    // other binary file would carry a listing nothing shows.
    let archive = if binary && list_archive { zip_listing(&mut file, size) } else { None };
    let (content, encoding) = if binary {
        (String::new(), None)
    } else {
        let (text, label) = koko_git::decode_text(&buf, truncated, forced_encoding);
        (text, label.map(str::to_string))
    };
    Ok(koko_protocol::methods::FilesReadResult {
        content,
        encoding,
        truncated,
        binary,
        size,
        version: Some(version),
        unchanged: false,
        read_only,
        archive,
    })
}

/// The ZIP containers the file pane lists (#48), matching the desktop gate.
pub(crate) fn is_zip_container(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    ["zip", "jar", "war", "ear"].iter().any(|kind| ext.eq_ignore_ascii_case(kind))
}

/// Archive listing bounds (#48): only the central directory is read, never an
/// entry body, so a decompression bomb costs the directory bytes alone.
const MAX_ARCHIVE_ENTRIES_SHOWN: usize = 500;
const MAX_ARCHIVE_DIRECTORY_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ARCHIVE_NAME_CHARS: usize = 512;

fn zip_u16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn zip_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes([*bytes.get(at)?, *bytes.get(at + 1)?, *bytes.get(at + 2)?, *bytes.get(at + 3)?]))
}

fn zip_u64(bytes: &[u8], at: usize) -> Option<u64> {
    let mut raw = [0u8; 8];
    raw.copy_from_slice(bytes.get(at..at + 8)?);
    Some(u64::from_le_bytes(raw))
}

/// Entry sizes, resolving the ZIP64 extra field when a size carries the
/// 0xffffffff sentinel. A sentinel with no readable extra value is malformed:
/// showing the sentinel itself would read as a plain 4 GiB entry.
fn zip_entry_sizes(extra: &[u8], size: u32, compressed: u32) -> Option<(u64, u64)> {
    if size != 0xffff_ffff && compressed != 0xffff_ffff {
        return Some((size as u64, compressed as u64));
    }
    let mut at = 0usize;
    while at + 4 <= extra.len() {
        let field = zip_u16(extra, at)?;
        let len = zip_u16(extra, at + 2)? as usize;
        let value = extra.get(at + 4..at + 4 + len)?;
        if field == 0x0001 {
            // Values appear only for the fields carrying the sentinel, in
            // uncompressed then compressed order.
            let mut read = 0usize;
            let mut take = |needed: bool, fallback: u32| -> Option<u64> {
                if !needed {
                    return Some(fallback as u64);
                }
                let resolved = zip_u64(value, read)?;
                read += 8;
                Some(resolved)
            };
            return Some((take(size == 0xffff_ffff, size)?, take(compressed == 0xffff_ffff, compressed)?));
        }
        at += 4 + len;
    }
    None
}

/// List a ZIP container from its central directory, or `None` when the file is
/// not a readable single-disk ZIP (a ZIP64 end record and multi-disk included:
/// the pane keeps its archive note for those; a ZIP64 entry size still
/// resolves from its extra field). Names are returned as stored, except
/// control and text-direction characters, which would let a name fake rows or
/// reorder its own spelling in the pane. Names are never resolved against the
/// filesystem; no entry is extracted.
fn zip_listing(file: &mut std::fs::File, size: u64) -> Option<koko_protocol::methods::ArchiveListing> {
    use std::io::{Read, Seek, SeekFrom};
    // The end record sits in the last 22 bytes plus a comment of up to 64 KiB.
    let tail_len = size.min(22 + 65_535);
    if tail_len < 22 {
        return None;
    }
    file.seek(SeekFrom::Start(size - tail_len)).ok()?;
    let mut tail = Vec::with_capacity(tail_len as usize);
    file.by_ref().take(tail_len).read_to_end(&mut tail).ok()?;
    if tail.len() as u64 != tail_len {
        return None;
    }
    let mut end = None;
    for at in (0..=tail.len() - 22).rev() {
        if zip_u32(&tail, at) == Some(0x0605_4b50) && at + 22 + zip_u16(&tail, at + 20)? as usize == tail.len() {
            end = Some(at);
            break;
        }
    }
    let end = end?;
    let record = &tail[end..];
    // Multi-disk archives and ZIP64 sentinels stay unlisted rather than guessed.
    if zip_u16(record, 4)? != 0 || zip_u16(record, 6)? != 0 {
        return None;
    }
    let total = zip_u16(record, 10)? as u64;
    if zip_u16(record, 8)? as u64 != total || total == 0xffff {
        return None;
    }
    let directory_bytes = zip_u32(record, 12)? as u64;
    let directory_offset = zip_u32(record, 16)? as u64;
    if directory_bytes == 0xffff_ffff || directory_offset == 0xffff_ffff {
        return None;
    }
    if (total == 0) != (directory_bytes == 0) {
        return None;
    }
    let end_at = size - tail_len + end as u64;
    // A prepended stub shifts every stored offset by the same amount.
    let shift = end_at.checked_sub(directory_bytes)?.checked_sub(directory_offset)?;
    let read_bytes = directory_bytes.min(MAX_ARCHIVE_DIRECTORY_BYTES);
    file.seek(SeekFrom::Start(directory_offset + shift)).ok()?;
    let mut directory = Vec::with_capacity(read_bytes as usize);
    file.by_ref().take(read_bytes).read_to_end(&mut directory).ok()?;
    let mut entries = Vec::new();
    let mut at = 0usize;
    let mut malformed = false;
    while (entries.len() as u64) < total && entries.len() < MAX_ARCHIVE_ENTRIES_SHOWN {
        let Some(name_len) = zip_u16(&directory, at + 28).map(usize::from) else {
            malformed = true;
            break;
        };
        let extra_len = zip_u16(&directory, at + 30).map(usize::from).unwrap_or(0);
        let comment_len = zip_u16(&directory, at + 32).map(usize::from).unwrap_or(0);
        let record_len =
            46usize.checked_add(name_len).and_then(|len| len.checked_add(extra_len)).and_then(|len| len.checked_add(comment_len));
        let Some(record_len) = record_len.filter(|len| at + len <= directory.len()) else {
            malformed = true;
            break;
        };
        if zip_u32(&directory, at) != Some(0x0201_4b50) {
            malformed = true;
            break;
        }
        let name_bytes = &directory[at + 46..at + 46 + name_len];
        let extra = &directory[at + 46 + name_len..at + 46 + name_len + extra_len];
        let Some((entry_size, compressed_size)) = zip_entry_sizes(
            extra,
            zip_u32(&directory, at + 24).unwrap_or(0),
            zip_u32(&directory, at + 20).unwrap_or(0),
        ) else {
            malformed = true;
            break;
        };
        let shown = |ch: char| {
            if ch.is_control()
                || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
            {
                '\u{fffd}'
            } else {
                ch
            }
        };
        let mut name: String = String::from_utf8_lossy(name_bytes).chars().map(shown).take(MAX_ARCHIVE_NAME_CHARS).collect();
        if name.chars().count() == MAX_ARCHIVE_NAME_CHARS && String::from_utf8_lossy(name_bytes).chars().count() > MAX_ARCHIVE_NAME_CHARS {
            name.push('\u{2026}');
        }
        entries.push(koko_protocol::methods::ArchiveEntry {
            directory: matches!(name_bytes.last(), Some(b'/') | Some(b'\\')),
            encrypted: zip_u16(&directory, at + 8).unwrap_or(0) & 1 != 0,
            size: entry_size,
            compressed_size,
            name,
        });
        at += record_len;
    }
    if entries.is_empty() && total > 0 {
        return None;
    }
    let truncated = malformed || (entries.len() as u64) < total;
    Some(koko_protocol::methods::ArchiveListing { entries, total_entries: total, truncated })
}

/// Read up to `max_bytes` of a project file; binary files return no content.
/// When the file's version still equals `if_version`, nothing is read.
pub async fn read_file(
    root: &Path,
    rel: &str,
    max_bytes: u64,
    if_version: Option<&str>,
) -> Result<koko_protocol::methods::FilesReadResult> {
    read_file_as(root, rel, max_bytes, if_version, None).await
}

/// `read_file`, with a manual legacy-encoding override (`None` detects).
pub async fn read_file_as(
    root: &Path,
    rel: &str,
    max_bytes: u64,
    if_version: Option<&str>,
    encoding: Option<&str>,
) -> Result<koko_protocol::methods::FilesReadResult> {
    let root = root.to_path_buf();
    let rel = rel.to_string();
    let if_version = if_version.map(str::to_owned);
    let encoding = encoding.map(str::to_owned);
    let key = root.join(&rel).to_string_lossy().into_owned();
    let name = crate::read_gate::display_name(Path::new(&rel));
    crate::read_gate::blocking(&key, &name, move || -> Result<koko_protocol::methods::FilesReadResult> {
        let canon_root = std::fs::canonicalize(&root)?;
        let target = resolve(&canon_root, &rel)?;
        let file = open_verified_read(&canon_root, &target)?;
        let list_archive = is_zip_container(Path::new(&rel));
        read_verified_handle(file, max_bytes, if_version.as_deref(), false, encoding.as_deref(), list_archive)
    })
    .await
}

#[cfg(unix)]
fn write_and_replace_verified(
    dir_guard: &DirGuard,
    _dir: &Path,
    target: &Path,
    temp_name: &str,
    content: &[u8],
    existing_meta: &std::fs::Metadata,
) -> Result<std::fs::Metadata> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;

    let target_name = target.file_name().ok_or_else(|| anyhow::anyhow!("missing target file name"))?;
    let c_target = c_component(target_name)?;
    let c_temp = c_component(std::ffi::OsStr::new(temp_name))?;
    let verify_target_not_swapped = || -> Result<()> {
        // SAFETY: `dir_guard` is an open directory fd; `stat` is zeroed C struct populated on success.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::fstatat(dir_guard.as_raw_fd(), c_target.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
        anyhow::ensure!(rc == 0, std::io::Error::last_os_error());
        anyhow::ensure!(
            (st.st_mode & libc::S_IFMT) == libc::S_IFREG
                && st.st_dev as u64 == existing_meta.dev()
                && st.st_ino as u64 == existing_meta.ino(),
            "The file changed or was replaced while saving."
        );
        Ok(())
    };
    verify_target_not_swapped()?;
    let temp_fd = openat_fd(
        Some(dir_guard.as_raw_fd()),
        std::ffi::OsStr::new(temp_name),
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )?;
    let mut temp_file = std::fs::File::from(temp_fd);
    let outcome = (|| -> Result<std::fs::Metadata> {
        temp_file.set_permissions(existing_meta.permissions())?;
        temp_file.write_all(content)?;
        temp_file.sync_all()?;
        verify_target_not_swapped()?;
        // SAFETY: both `c_temp` and `c_target` are NUL-terminated names under the verified `dir_guard`.
        if unsafe { libc::renameat(dir_guard.as_raw_fd(), c_temp.as_ptr(), dir_guard.as_raw_fd(), c_target.as_ptr()) } < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let reopened = openat_verified_regular(Some(dir_guard.as_raw_fd()), target_name)?;
        Ok(reopened.metadata()?)
    })();
    if outcome.is_err() {
        // SAFETY: cleanup best-effort on the verified parent directory fd.
        unsafe { libc::unlinkat(dir_guard.as_raw_fd(), c_temp.as_ptr(), 0) };
    }
    outcome
}

#[cfg(not(unix))]
fn write_and_replace_verified(
    _dir_guard: &DirGuard,
    dir: &Path,
    target: &Path,
    temp_name: &str,
    content: &[u8],
    existing_meta: &std::fs::Metadata,
) -> Result<std::fs::Metadata> {
    use std::io::Write;
    let temp = dir.join(temp_name);
    let outcome = (|| -> Result<std::fs::Metadata> {
        {
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
            #[cfg(windows)]
            {
                use std::os::windows::io::AsHandle;
                let final_temp = handle_final_path(file.as_handle())?;
                anyhow::ensure!(final_temp.parent() == Some(dir), "Temporary file escaped verified directory.");
            }
            file.set_permissions(existing_meta.permissions())?;
            file.write_all(content)?;
            file.sync_all()?;
        }
        let sym = std::fs::symlink_metadata(target)?;
        anyhow::ensure!(!sym.file_type().is_symlink() && std::fs::canonicalize(target)? == target, "Target changed before rename.");
        std::fs::rename(&temp, target)?;
        let mut opt = std::fs::OpenOptions::new();
        opt.read(true);
        let reopened = opt.open(target)?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsHandle;
            anyhow::ensure!(handle_final_path(reopened.as_handle())? == target, "Target changed after rename.");
        }
        Ok(reopened.metadata()?)
    })();
    if outcome.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    outcome
}

/// Replace an existing project file with `content`: same directory temp file,
/// fsync, permissions kept, then an atomic rename over the original. Paths go
/// through `resolve` (no `..`, `.git`, secrets or symlink escapes), and
/// generated folders are not saved into. A symlinked file is written through
/// to its target, which must itself pass both checks, so a link cannot reach
/// `.env` or `.git`. With `expected_version`, a file that changed since is
/// left alone and the write fails with a conflict; daemon saves are serialized
/// so two clients racing on one version cannot both win.
#[cfg(test)]
pub async fn write_file(
    root: &Path,
    rel: &str,
    content: String,
    expected_version: Option<&str>,
) -> Result<koko_protocol::methods::FilesWriteResult> {
    write_file_as(root, rel, content, expected_version, None, false).await
}

/// `write_file`, preserving the legacy `encoding` the file was read in. A
/// character that encoding cannot represent fails the save so the client
/// can ask before converting; `convert_to_utf8` is that explicit choice.
pub async fn write_file_as(
    root: &Path,
    rel: &str,
    content: String,
    expected_version: Option<&str>,
    encoding: Option<&str>,
    convert_to_utf8: bool,
) -> Result<koko_protocol::methods::FilesWriteResult> {
    anyhow::ensure!(content.len() <= MAX_WRITE_BYTES, "This file is over 2 MiB. Edit it in your editor instead.");
    let root = root.to_path_buf();
    let expected = expected_version.map(str::to_owned);
    let encoding = encoding.map(str::to_owned);
    let rel = rel.to_string();
    tokio::task::spawn_blocking(move || -> Result<koko_protocol::methods::FilesWriteResult> {
        use std::io::Read;
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        static SAVING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _saving = SAVING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let canon_root = std::fs::canonicalize(&root)?;
        let target = resolve(&canon_root, &rel)?;
        let real = target.strip_prefix(&canon_root).map_err(|_| anyhow::anyhow!(OUTSIDE))?;
        let named = rel.split('/').chain(real.components().filter_map(|part| part.as_os_str().to_str()));
        if let Some(folder) = generated_folder(named) {
            anyhow::bail!("{folder} holds generated files, so Koko doesn't save into it. Change the source that generates it instead.");
        }
        let mut existing_file = open_verified_read(&canon_root, &target)?;
        let meta = existing_file.metadata()?;
        if let Some(expected) = expected
            && expected != file_version(&meta)
        {
            return Err(WriteConflict.into());
        }
        let mut existing = Vec::with_capacity((meta.len() as usize).min(4 * MAX_WRITE_BYTES));
        existing_file.by_ref().take(4 * MAX_WRITE_BYTES as u64).read_to_end(&mut existing)?;
        drop(existing_file);
        anyhow::ensure!(!existing[..existing.len().min(8192)].contains(&0), "This is a binary file. Edit it in your editor instead.");
        // Preserve the file's encoding (#167): the label the client read
        // with wins, then detection on what is on disk, then UTF-8. Only an
        // explicit conversion writes UTF-8 over a legacy file, and a
        // character the encoding cannot represent fails instead of
        // silently corrupting the file.
        let bytes: Vec<u8> = if convert_to_utf8 {
            content.into_bytes()
        } else if let Some(label) = encoding.as_deref().or_else(|| koko_git::detected_encoding(&existing)) {
            koko_git::encode_text(&content, label)
                .ok_or_else(|| anyhow::anyhow!("Some characters cannot be saved in {label}. Convert the file to UTF-8 to save them."))?
        } else {
            anyhow::ensure!(
                std::str::from_utf8(&existing).map_or_else(|error| error.error_len().is_none(), |_| true),
                "This file is not UTF-8 text. Edit it in your editor instead."
            );
            content.into_bytes()
        };
        let dir = target.parent().ok_or_else(|| anyhow::anyhow!("not a file: {rel}"))?;
        let (_, canon_dir, dir_guard) = open_verified_dir(&canon_root, dir)?;
        let target_name = target.file_name().ok_or_else(|| anyhow::anyhow!("not a file: {rel}"))?;
        let name = target_name.to_string_lossy();
        let unique = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let temp_name = format!(".{name}.koko-{}-{unique}.tmp", std::process::id());
        let new_meta = write_and_replace_verified(&dir_guard, &canon_dir, &target, &temp_name, &bytes, &meta)?;
        Ok(koko_protocol::methods::FilesWriteResult { version: file_version(&new_meta), size: new_meta.len() })
    })
    .await?
}

/// The file changed on disk after the client read it.
#[derive(Debug)]
pub struct WriteConflict;
impl std::fmt::Display for WriteConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The file changed on disk since you opened it. Reload it, or save again to overwrite.")
    }
}
impl std::error::Error for WriteConflict {}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut chars = needle.chars();
    let mut current = chars.next();
    for c in haystack.chars() {
        if Some(c) == current {
            current = chars.next();
            if current.is_none() {
                return true;
            }
        }
    }
    current.is_none()
}

/// Browse on the host that will execute the project, including directories
/// outside existing projects. No shell expansion or subprocess is involved.
pub async fn browse_directories(path: Option<String>) -> anyhow::Result<koko_protocol::methods::ProjectsBrowseResult> {
    use koko_protocol::methods::{ProjectDirectory, ProjectsBrowseResult};
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_owned());
    let root = match path.as_deref().filter(|value| !value.is_empty()) {
        None | Some("~") => home.clone().ok_or_else(|| anyhow::anyhow!("Enter an absolute directory path"))?,
        Some(value) if value.starts_with("~/") => home.ok_or_else(|| anyhow::anyhow!("Home directory is unavailable"))?.join(&value[2..]),
        Some(value) => std::path::PathBuf::from(value),
    };
    anyhow::ensure!(root.is_absolute(), "Enter an absolute directory path on this environment");
    let root = tokio::fs::canonicalize(root).await?;
    let mut reader = tokio::fs::read_dir(&root).await?;
    let mut directories = Vec::new();
    let mut has_more = false;
    while let Some(entry) = reader.next_entry().await? {
        let kind = entry.file_type().await?;
        if kind.is_dir() || (kind.is_symlink() && tokio::fs::metadata(entry.path()).await.is_ok_and(|metadata| metadata.is_dir())) {
            if directories.len() >= 1000 {
                has_more = true;
                break;
            }
            directories
                .push(ProjectDirectory { name: entry.file_name().to_string_lossy().into(), path: entry.path().to_string_lossy().into() });
        }
    }
    directories.sort_by_key(|directory| directory.name.to_lowercase());
    Ok(ProjectsBrowseResult {
        path: root.to_string_lossy().into(),
        parent: root.parent().map(|path| path.to_string_lossy().into()),
        directories,
        has_more,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::files_outside::OutsideAccess;

    use super::{
        CachedIndex, DirListingCache, FileIndexCache, MAX_DIR_SLOTS, MAX_INDEX_SLOTS, PanelSearches, WriteConflict, list_dir, listing_root,
        rank, rank_folders, read_file, read_thread_file, resolve_thread_files, search, split_location, write_file, write_file_as,
        write_thread_file,
    };

    #[tokio::test]
    async fn legacy_encoded_files_read_decoded_and_save_in_their_encoding() {
        let base = std::env::temp_dir().join(format!("koko-legacy-test-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        // 你好世界，这是一个中文文本文件 in GBK, repeated past 1 MB.
        let line: &[u8] =
            b"\xC4\xE3\xBA\xC3\xCA\xC0\xBD\xE7\xA3\xAC\xD5\xE2\xCA\xC7\xD2\xBB\xB8\xF6\xD6\xD0\xCE\xC4\xCE\xC4\xB1\xBE\xCE\xC4\xBC\xFE\n";
        let big = line.repeat(1024 * 1024 / line.len() + 1);
        std::fs::write(root.join("notes.txt"), &big).unwrap();
        let read = read_file(&root, "notes.txt", 2 * 1024 * 1024, None).await.unwrap();
        assert_eq!(read.encoding.as_deref(), Some("GBK"));
        assert!(read.content.starts_with("你好世界，这是一个中文文本文件\n"));
        assert!(!read.content.contains('\u{FFFD}'));
        // Saving the decoded text writes GBK back, byte for byte.
        let saved = write_file_as(&root, "notes.txt", read.content.clone(), read.version.as_deref(), read.encoding.as_deref(), false)
            .await
            .unwrap();
        assert_eq!(std::fs::read(root.join("notes.txt")).unwrap(), big);
        // A character GBK cannot represent fails the save, file untouched,
        // until the user explicitly converts to UTF-8.
        let refused =
            write_file_as(&root, "notes.txt", "café 한국어\n".into(), Some(&saved.version), Some("GBK"), false).await.unwrap_err();
        assert!(refused.to_string().contains("cannot be saved in GBK"), "{refused}");
        assert_eq!(std::fs::read(root.join("notes.txt")).unwrap(), big);
        write_file_as(&root, "notes.txt", "café 한국어\n".into(), Some(&saved.version), Some("GBK"), true).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("notes.txt")).unwrap(), "café 한국어\n");
        // Valid UTF-8 with a BOM is never re-decoded or relabeled.
        std::fs::write(root.join("utf8.txt"), "\u{FEFF}héllo\n").unwrap();
        let utf8 = read_file(&root, "utf8.txt", 1024, None).await.unwrap();
        assert_eq!(utf8.encoding, None);
        assert_eq!(utf8.content, "\u{FEFF}héllo\n");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn writes_replace_files_atomically_and_detect_changes_on_disk() {
        let base = std::env::temp_dir().join(format!("koko-write-test-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/app.ts"), "const a = 1;\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(root.join("src/app.ts"), std::fs::Permissions::from_mode(0o750)).unwrap();
        }
        let read = read_file(&root, "src/app.ts", 1024, None).await.unwrap();
        let version = read.version.clone().unwrap();
        // A matching `if_version` skips the read.
        let same = read_file(&root, "src/app.ts", 1024, Some(&version)).await.unwrap();
        assert!(same.unchanged && same.content.is_empty());

        let saved = write_file(&root, "src/app.ts", "const a = 2;\n".into(), Some(&version)).await.unwrap();
        assert_ne!(saved.version, version);
        assert_eq!(saved.size, 13);
        assert_eq!(std::fs::read_to_string(root.join("src/app.ts")).unwrap(), "const a = 2;\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(root.join("src/app.ts")).unwrap().permissions().mode() & 0o777, 0o750);
        }
        let after = read_file(&root, "src/app.ts", 1024, Some(&version)).await.unwrap();
        assert!(!after.unchanged);
        assert_eq!(after.version.as_deref(), Some(saved.version.as_str()));
        // No temp file is left behind.
        assert_eq!(std::fs::read_dir(root.join("src")).unwrap().count(), 1);

        // The old version is stale now: a write based on it is a conflict and changes nothing.
        let conflict = write_file(&root, "src/app.ts", "lost".into(), Some(&version)).await.unwrap_err();
        assert!(conflict.is::<WriteConflict>());
        assert_eq!(std::fs::read_to_string(root.join("src/app.ts")).unwrap(), "const a = 2;\n");
        // Without a version the write overwrites ("Keep mine").
        write_file(&root, "src/app.ts", "mine".into(), None).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("src/app.ts")).unwrap(), "mine");

        std::fs::write(root.join(".env"), "SECRET=1").unwrap();
        std::fs::write(root.join("blob.bin"), b"\0\x01").unwrap();
        std::fs::write(root.join("latin1.txt"), b"caf\xe9\n").unwrap();
        std::fs::write(base.join("outside.ts"), "x").unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();
        for path in ["../outside.ts", ".env", "missing.ts", "src", "node_modules/pkg/index.js", "blob.bin"] {
            assert!(write_file(&root, path, "x".into(), None).await.is_err(), "{path} must not be writable");
        }
        // A legacy-encoded file is writable now (#167), in its own encoding.
        write_file(&root, "latin1.txt", "café\n".into(), None).await.unwrap();
        assert_eq!(std::fs::read(root.join("latin1.txt")).unwrap(), b"caf\xe9\n");
        assert!(write_file(&root, "src/app.ts", "x".repeat(super::MAX_WRITE_BYTES + 1), None).await.is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("outside.ts"), root.join("escape.ts")).unwrap();
            assert!(write_file(&root, "escape.ts", "x".into(), None).await.is_err());
            assert!(write_thread_file(&root, "escape.ts", "x".into(), None).await.is_err());
            assert_eq!(std::fs::read_to_string(base.join("outside.ts")).unwrap(), "x");
            // A link inside the project may not reach a hidden or generated file either.
            std::os::unix::fs::symlink(root.join(".env"), root.join("src/env.ts")).unwrap();
            assert!(write_file(&root, "src/env.ts", "x".into(), None).await.is_err());
            assert_eq!(std::fs::read_to_string(root.join(".env")).unwrap(), "SECRET=1");
            std::fs::remove_file(root.join("src/env.ts")).unwrap();
        }

        // Thread files resolve against the cwd, absolute paths inside it included.
        let absolute = std::fs::canonicalize(root.join("src/app.ts")).unwrap();
        let indexes = FileIndexCache::default();
        let thread = read_thread_file(&indexes, &root, &absolute.to_string_lossy(), 1024, None, &OutsideAccess::none()).await.unwrap();
        let saved = write_thread_file(&root, &absolute.to_string_lossy(), "thread".into(), thread.version.as_deref()).await.unwrap();
        assert_eq!(std::fs::read_to_string(&absolute).unwrap(), "thread");
        assert!(write_thread_file(&root, "../outside.ts", "x".into(), None).await.is_err());
        assert!(write_thread_file(&root, "src/app.ts", "x".into(), thread.version.as_deref()).await.unwrap_err().is::<WriteConflict>());
        assert!(
            read_thread_file(&indexes, &root, "src/app.ts", 1024, Some(&saved.version), &OutsideAccess::none()).await.unwrap().unchanged
        );
        std::fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn resolves_answer_file_references_against_the_workspace() {
        let base = std::env::temp_dir().join(format!("koko-resolve-test-{}", uuid::Uuid::new_v4()));
        let dir = &base.join("workspace");
        for file in
            ["src/dashboard/UnlockPremium.tsx", "src/server/email/templates.ts", "a/index.ts", "b/index.ts", ".env", "docs/My File.md"]
        {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), "x").unwrap();
        }
        std::fs::create_dir_all(dir.join("panduan")).unwrap();
        std::fs::write(base.join("secret.ts"), "x").unwrap();
        let canonical = std::fs::canonicalize(dir).unwrap();
        let paths = [
            "src/dashboard/UnlockPremium.tsx",
            "UnlockPremium.tsx",
            "email/templates.ts",
            "index.ts",
            "/panduan",
            "/api/health",
            "panduan",
            ".env",
            "docs/My File.md",
            &canonical.join("src/server/email/templates.ts").to_string_lossy(),
            &base.join("secret.ts").to_string_lossy(),
            "../secret.ts",
            "test.everlace.cc",
        ]
        .map(String::from);
        let resolved = resolve_thread_files(&FileIndexCache::default(), dir, &paths).await.unwrap();
        assert_eq!(
            resolved,
            [
                Some("src/dashboard/UnlockPremium.tsx"),
                Some("src/dashboard/UnlockPremium.tsx"),
                Some("src/server/email/templates.ts"),
                None,
                None,
                None,
                None,
                None,
                Some("docs/My File.md"),
                Some("src/server/email/templates.ts"),
                None,
                None,
                None,
            ]
            .map(|path| path.map(String::from))
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// ADE-74: agents link files in dot-folders such as `.koko-artifacts/` and `.screenshots/`. Naming one opens it;
    /// `.git`, credential folders and env files stay closed, with the reason instead of "not found".
    #[tokio::test]
    async fn named_files_in_dot_folders_open_and_git_and_secrets_stay_closed() {
        let base = std::env::temp_dir().join(format!("koko-dot-folder-test-{}", uuid::Uuid::new_v4()));
        let dir = &base.join("workspace");
        for file in [
            ".koko-artifacts/ade-74/mockup.html",
            ".screenshots/home.png",
            ".claude/notes/plan.md",
            ".git/config",
            ".git/HEAD",
            ".ssh/id_ed25519",
            ".env",
            ".env.local",
            ".envrc",
            "apps/web/.env.production",
            "deploy/prod.env",
            ".env.example",
            "apps/web/.env.sample",
            "src/app.ts",
            "dist/report.html",
        ] {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), format!("<!-- {file} -->")).unwrap();
        }
        std::fs::write(base.join("outside.html"), "x").unwrap();
        let indexes = FileIndexCache::default();
        let read = |source: &str| {
            let (indexes, source) = (indexes.clone(), source.to_string());
            async move {
                read_thread_file(&indexes, dir, &source, 1024, None, &OutsideAccess::none())
                    .await
                    .map(|file| file.content)
                    .map_err(|e| e.to_string())
            }
        };

        // Chat links, project reads and saves all open agent dot-folders, and generated output opens to read.
        for file in [
            ".koko-artifacts/ade-74/mockup.html",
            ".screenshots/home.png",
            ".claude/notes/plan.md",
            ".env.example",
            "apps/web/.env.sample",
            "dist/report.html",
        ] {
            assert_eq!(read(file).await, Ok(format!("<!-- {file} -->")), "{file}");
            assert_eq!(read(&format!("{file}#L1")).await, Ok(format!("<!-- {file} -->")), "{file} with a location");
            assert!(read_file(dir, file, 1024, None).await.is_ok(), "{file} through files.read");
        }
        let resolved =
            resolve_thread_files(&indexes, dir, &[".koko-artifacts/ade-74/mockup.html".into(), ".env".into(), ".git/config".into()])
                .await
                .unwrap();
        assert_eq!(resolved, [Some(".koko-artifacts/ade-74/mockup.html".to_string()), None, None]);
        let read_back = read_file(dir, ".koko-artifacts/ade-74/mockup.html", 1024, None).await.unwrap();
        write_thread_file(dir, ".koko-artifacts/ade-74/mockup.html", "<p>edited</p>".into(), read_back.version.as_deref()).await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(".koko-artifacts/ade-74/mockup.html")).unwrap(), "<p>edited</p>");
        let saved = write_file(dir, "dist/report.html", "x".into(), None).await.unwrap_err().to_string();
        assert!(saved.contains("generated files"), "{saved}");

        // Refusals say why, and never that an existing file is missing.
        let refused = |message: &str, reason: &str| {
            assert!(message.contains(reason), "{message:?} should say {reason:?}");
            assert!(!message.contains("not found") && !message.contains("does not exist"), "{message:?}");
        };
        for file in [".git/config", ".git/HEAD"] {
            refused(&read(file).await.unwrap_err(), "inside .git");
            refused(&read_file(dir, file, 1024, None).await.unwrap_err().to_string(), "inside .git");
            refused(&write_thread_file(dir, file, "x".into(), None).await.unwrap_err().to_string(), "inside .git");
        }
        refused(&read(".ssh/id_ed25519").await.unwrap_err(), "holds credentials");
        for file in [".env", ".env.local", ".envrc", "apps/web/.env.production", "deploy/prod.env"] {
            refused(&read(file).await.unwrap_err(), "may hold secrets");
            refused(&read_file(dir, file, 1024, None).await.unwrap_err().to_string(), "may hold secrets");
            refused(&write_file(dir, file, "x".into(), None).await.unwrap_err().to_string(), "may hold secrets");
        }
        // `..` through an agent folder reaches the same refusal, and leaving the project is still refused.
        refused(&read(".koko-artifacts/../.env").await.unwrap_err(), "may hold secrets");
        refused(&read_file(dir, ".koko-artifacts/../.env", 1024, None).await.unwrap_err().to_string(), "without `.`, `..`");
        refused(&read_file(dir, "../outside.html", 1024, None).await.unwrap_err().to_string(), "without `.`, `..`");
        assert!(read("../outside.html").await.unwrap_err().contains("outside the conversation's workspace"));
        // A missing file is still reported as missing.
        assert!(read(".koko-artifacts/ade-74/gone.html").await.unwrap_err().starts_with("File not found"));
        assert!(read_file(dir, ".screenshots/gone.png", 1024, None).await.unwrap_err().to_string().contains("does not exist"));

        #[cfg(unix)]
        {
            // Links inside the project cannot reach .git, secrets or the outside, whatever they are called.
            std::os::unix::fs::symlink(dir.join(".env"), dir.join("src/settings.txt")).unwrap();
            std::os::unix::fs::symlink(dir.join(".git"), dir.join("src/repo")).unwrap();
            std::os::unix::fs::symlink(base.join("outside.html"), dir.join(".koko-artifacts/escape.html")).unwrap();
            refused(&read("src/settings.txt").await.unwrap_err(), "may hold secrets");
            refused(&read_file(dir, "src/settings.txt", 1024, None).await.unwrap_err().to_string(), "may hold secrets");
            refused(&write_file(dir, "src/settings.txt", "x".into(), None).await.unwrap_err().to_string(), "may hold secrets");
            refused(&read("src/repo/config").await.unwrap_err(), "inside .git");
            refused(&read_file(dir, "src/repo/config", 1024, None).await.unwrap_err().to_string(), "inside .git");
            refused(&read_file(dir, ".koko-artifacts/escape.html", 1024, None).await.unwrap_err().to_string(), "outside the project");
            assert!(read(".koko-artifacts/escape.html").await.unwrap_err().contains("outside the conversation's workspace"));
            assert_eq!(std::fs::read_to_string(dir.join(".env")).unwrap(), "<!-- .env -->");
        }

        // The tree still hides dotfiles, but a named agent folder lists, and .git does not.
        let names = |entries: Vec<koko_protocol::methods::FileEntry>| entries.into_iter().map(|entry| entry.name).collect::<Vec<_>>();
        let top = names(list_dir(dir, "").await.unwrap());
        assert!(!top.iter().any(|name| name == ".koko-artifacts" || name == ".git" || name == ".env"), "{top:?}");
        assert!(top.iter().any(|name| name == ".env.example"), "{top:?}");
        assert_eq!(names(list_dir(dir, ".koko-artifacts").await.unwrap()), ["ade-74"]);
        refused(&list_dir(dir, ".git").await.unwrap_err().to_string(), "inside .git");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[tokio::test]
    async fn listings_carry_size_and_change_time() {
        let base = std::env::temp_dir().join(format!("koko-list-meta-test-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("notes.txt"), "hello").unwrap();
        let entries = list_dir(&root, "").await.unwrap();
        let file = entries.iter().find(|entry| entry.name == "notes.txt").unwrap();
        assert_eq!(file.size, Some(5));
        let changed = file.modified_at.expect("a change time from this machine");
        assert!((chrono::Utc::now() - changed).num_seconds().abs() < 60);
        let folder = entries.iter().find(|entry| entry.name == "src").unwrap();
        assert_eq!(folder.size, None);
        assert!(folder.modified_at.is_some());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[tokio::test]
    async fn a_thread_lists_its_own_worktree_and_cannot_leave_it() {
        let base = std::env::temp_dir().join(format!("koko-list-root-test-{}", uuid::Uuid::new_v4()));
        let (project, worktree) = (base.join("repo"), base.join("worktrees/abc"));
        for (root, file) in [(&project, "main-only.txt"), (&worktree, "dist/out.pdf"), (&worktree, "src/branch.rs")] {
            std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
            std::fs::write(root.join(file), "x").unwrap();
        }
        let (id, other) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let (project_path, worktree_path) = (project.to_string_lossy().into_owned(), worktree.to_string_lossy().into_owned());
        let names = |entries: Vec<koko_protocol::methods::FileEntry>| entries.into_iter().map(|entry| entry.path).collect::<Vec<_>>();

        assert_eq!(listing_root(id, &project_path, None).unwrap(), project);
        let root = listing_root(id, &project_path, Some((id, &worktree_path))).unwrap();
        assert_eq!(names(list_dir(&root, "").await.unwrap()), ["src"], "dist is skipped in the tree, as in the project");
        assert_eq!(names(list_dir(&root, "dist").await.unwrap()), ["dist/out.pdf"], "but lists when asked by name");
        // Paths stay inside the thread's workspace: no `..`, and no link out of it.
        assert!(list_dir(&root, "../../repo").await.is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&project, worktree.join("src/main")).unwrap();
            assert!(list_dir(&root, "src/main").await.unwrap_err().to_string().contains("outside the project"));
        }
        // A thread of another project never roots a listing.
        assert!(listing_root(other, &project_path, Some((id, &worktree_path))).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn splits_line_locations_off_a_path() {
        for (path, expected) in [
            ("apps/gpuix/src/sidebar/rows.tsx#L390", ("apps/gpuix/src/sidebar/rows.tsx", Some(390))),
            ("rows.tsx#L10-L20", ("rows.tsx", Some(10))),
            ("rows.tsx#L10-20", ("rows.tsx", Some(10))),
            ("rows.tsx#L10C4-L12C2", ("rows.tsx", Some(10))),
            ("src/a.rs:42", ("src/a.rs", Some(42))),
            ("src/a.rs:42:7", ("src/a.rs", Some(42))),
            ("src/a.rs", ("src/a.rs", None)),
            ("src/a.rs#readme", ("src/a.rs#readme", None)),
            ("src/a.rs#L", ("src/a.rs#L", None)),
            ("src/a.rs#L1x", ("src/a.rs#L1x", None)),
            ("src/a.rs:", ("src/a.rs:", None)),
        ] {
            assert_eq!(split_location(path), expected, "{path}");
        }
    }

    /// ADE-66: the agent had `cd`'d into `apps/gpuix/src` and wrote its links from there.
    #[tokio::test]
    async fn opens_links_from_the_workspace_root_whatever_folder_the_agent_was_in() {
        let base = std::env::temp_dir().join(format!("koko-thread-file-test-{}", uuid::Uuid::new_v4()));
        let dir = &base.join("workspace");
        for file in ["apps/gpuix/src/sidebar/rows.tsx", "apps/gpuix/src/ui.tsx", "crates/x/src/ui.tsx", "weird:3.txt"] {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), format!("// {file}")).unwrap();
        }
        std::fs::write(base.join("outside.png"), "x").unwrap();
        let indexes = FileIndexCache::default();
        let read = |source: String| {
            let indexes = indexes.clone();
            async move {
                read_thread_file(&indexes, dir, &source, 1024, None, &OutsideAccess::none())
                    .await
                    .map(|file| file.content)
                    .map_err(|e| e.to_string())
            }
        };
        let rows = "// apps/gpuix/src/sidebar/rows.tsx";
        // From the root, with and without a location.
        assert_eq!(read("apps/gpuix/src/sidebar/rows.tsx".into()).await.as_deref(), Ok(rows));
        assert_eq!(read("apps/gpuix/src/sidebar/rows.tsx#L390".into()).await.as_deref(), Ok(rows));
        assert_eq!(read("apps/gpuix/src/sidebar/rows.tsx:390:2".into()).await.as_deref(), Ok(rows));
        assert_eq!(read("./apps/gpuix/src/sidebar/rows.tsx#L3-L9".into()).await.as_deref(), Ok(rows));
        // Absolute, inside the workspace.
        let absolute = std::fs::canonicalize(dir).unwrap().join("apps/gpuix/src/sidebar/rows.tsx");
        assert_eq!(read(format!("{}#L1", absolute.display())).await.as_deref(), Ok(rows));
        // Written from the shell's folder: the only file that ends with it.
        assert_eq!(read("sidebar/rows.tsx#L390".into()).await.as_deref(), Ok(rows));
        // Two files end with it: say so instead of guessing.
        assert!(read("src/ui.tsx".into()).await.unwrap_err().starts_with("Several files match"));
        assert_eq!(read("gpuix/src/ui.tsx".into()).await.as_deref(), Ok("// apps/gpuix/src/ui.tsx"));
        // A file whose name contains a location-like suffix still opens as itself.
        assert_eq!(read("weird:3.txt".into()).await.as_deref(), Ok("// weird:3.txt"));
        // Missing and outside answer differently, and a relative escape stays refused.
        assert!(read("sidebar/missing.tsx#L1".into()).await.unwrap_err().starts_with("File not found"));
        assert!(read(base.join("outside.png").display().to_string()).await.unwrap_err().contains("outside the conversation's workspace"));
        assert!(read("../outside.png".into()).await.unwrap_err().contains("outside the conversation's workspace"));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn ranks_file_name_matches_first() {
        let files = vec!["src/views/sidebar.rs".into(), "docs/side-notes.md".into(), "src/app.rs".into(), "README.md".into()];
        let ranked = rank(&files, "side", 10);
        assert_eq!(ranked, vec!["docs/side-notes.md", "src/views/sidebar.rs"]);
    }

    #[test]
    fn ranking_reuses_keys_across_ascii_and_unicode_paths() {
        let files = vec!["Very/Long/Previous/Name.rs".into(), "K.rs".into(), "src/K.rs".into(), "k".into()];
        assert_eq!(rank(&files, " K.RS ", 10), ["K.rs", "src/K.rs"]);
        assert_eq!(rank(&files, "K.rs", 10), ["K.rs", "src/K.rs"]);
        assert_eq!(rank(&files, "  ", 10), ["k", "K.rs", "src/K.rs", "Very/Long/Previous/Name.rs"]);
    }

    #[test]
    fn exact_file_name_survives_the_cap() {
        // More weaker prefix matches than the cap, all on shorter paths: the
        // exact name still ranks first because scoring precedes truncation.
        let mut files: Vec<String> = (0..100).map(|i| format!("x{i:03}/main.rs2")).collect();
        files.push("very/deep/nested/dir/main.rs".into());
        let ranked = rank(&files, "main.rs", 10);
        assert_eq!(ranked.len(), 10);
        assert_eq!(ranked[0], "very/deep/nested/dir/main.rs");
    }

    #[test]
    fn equivalent_unicode_spellings_match_and_keep_original_paths() {
        let composed = "src/caf\u{e9}.rs".to_string();
        let decomposed = "src/cafe\u{301}.rs".to_string();
        // Decomposed query finds the composed name, and back; the returned
        // path is the original spelling either way.
        assert_eq!(rank(std::slice::from_ref(&composed), "cafe\u{301}.rs", 10), vec![composed.clone()]);
        assert_eq!(rank(std::slice::from_ref(&decomposed), "caf\u{e9}.rs", 10), vec![decomposed.clone()]);
        // A normalization collision keeps both entries, independently listed.
        let both = vec![composed.clone(), decomposed.clone()];
        let ranked = rank(&both, "caf\u{e9}.rs", 10);
        assert_eq!(ranked.len(), 2);
        assert!(ranked.contains(&composed) && ranked.contains(&decomposed));
    }

    #[test]
    fn subsequence_matches_paths() {
        let files = vec!["crates/koko-app/src/views/composer.rs".into(), "Cargo.toml".into()];
        let ranked = rank(&files, "kacomp", 10);
        assert_eq!(ranked, vec!["crates/koko-app/src/views/composer.rs"]);
    }

    #[test]
    fn empty_query_keeps_short_paths_first() {
        let files = vec!["src/very/deep/file.rs".into(), "a.rs".into()];
        assert_eq!(rank(&files, "", 10), vec!["a.rs", "src/very/deep/file.rs"]);
    }

    #[test]
    fn ranks_folders_from_indexed_files_once_each() {
        let files = vec![
            "src/views/sidebar.rs".into(),
            "src/views/composer.rs".into(),
            "src/app.rs".into(),
            "docs/My Notes (draft)/plan.md".into(),
            "README.md".into(),
        ];
        assert_eq!(rank_folders(&files, "views", 10), vec!["src/views"]);
        assert_eq!(rank_folders(&files, "notes", 10), vec!["docs/My Notes (draft)"]);
        assert_eq!(rank_folders(&files, "", 10), vec!["src", "docs", "src/views", "docs/My Notes (draft)"]);
        assert!(rank_folders(&files, "zzz", 10).is_empty());
    }

    #[tokio::test]
    async fn reuses_a_recent_project_file_index() {
        let dir = std::env::temp_dir().join(format!("koko-file-cache-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("one.txt"), "one").unwrap();
        let cache = FileIndexCache::default();
        let first = cache.list(&dir).await.unwrap();
        let second = cache.list(&dir).await.unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let index = cache.index(&dir).await.unwrap();
        assert!(index.folders.get().is_none());
        super::search(&cache, &dir, "one", 10).await.unwrap();
        assert!(index.folders.get().is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn bounds_project_file_index_slots() {
        let cache = FileIndexCache::default();
        for index in 0..MAX_INDEX_SLOTS + 3 {
            cache.slot(std::path::Path::new(&format!("/project-{index}"))).await;
        }
        assert_eq!(cache.slots.lock().await.len(), MAX_INDEX_SLOTS);
    }

    #[tokio::test]
    async fn expiry_timer_does_not_retain_an_evicted_slot() {
        let root = std::env::temp_dir().join(format!("koko-index-eviction-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("one.txt"), "one").unwrap();
        let cache = FileIndexCache::default();
        let files = cache.list(&root).await.unwrap();
        let evicted = Arc::downgrade(&cache.slot(&root).await);
        for index in 0..MAX_INDEX_SLOTS {
            cache.slot(std::path::Path::new(&format!("/other-project-{index}"))).await;
        }
        assert!(evicted.upgrade().is_none(), "expiry task must not retain the evicted index");
        assert_eq!(files.as_slice(), ["one.txt"], "active callers retain their shared result");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn keeps_an_in_flight_index_slot_past_the_ttl() {
        let cache = FileIndexCache::default();
        let root = std::path::Path::new("/slow-project");
        let in_flight = cache.slot(root).await;
        cache.slots.lock().await.get_mut(root).unwrap().last_used = std::time::Instant::now() - super::INDEX_CACHE_TTL;
        let reused = cache.slot(root).await;
        assert!(Arc::ptr_eq(&in_flight, &reused));
    }

    #[tokio::test]
    async fn expiry_releases_only_the_matching_file_index() {
        let cache = FileIndexCache::default();
        let slot = cache.slot(std::path::Path::new("/project")).await;
        let first_at = std::time::Instant::now();
        *slot.lock().await = Some(Arc::new(CachedIndex {
            loaded_at: first_at,
            files: Arc::new(vec!["large/file.txt".into()]),
            folders: Default::default(),
        }));
        FileIndexCache::expire(&slot, first_at).await;
        assert!(slot.lock().await.is_none());

        let newer_at = std::time::Instant::now();
        *slot.lock().await =
            Some(Arc::new(CachedIndex { loaded_at: newer_at, files: Arc::new(vec!["new/file.txt".into()]), folders: Default::default() }));
        FileIndexCache::expire(&slot, first_at).await;
        assert_eq!(slot.lock().await.as_ref().unwrap().files[0], "new/file.txt");
    }

    #[tokio::test]
    async fn directory_listings_are_cached_briefly_and_rechecked_on_delivery() {
        let root = std::env::temp_dir().join(format!("koko-dir-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/keep.txt"), "x").unwrap();
        std::fs::write(root.join("sub/gone.txt"), "x").unwrap();
        let cache = DirListingCache::default();
        let names = |entries: Vec<koko_protocol::methods::FileEntry>| entries.into_iter().map(|entry| entry.name).collect::<Vec<_>>();
        assert_eq!(names(cache.list(&root, "sub").await.unwrap()), ["gone.txt", "keep.txt"]);
        // Within the bound a new file is not listed yet (the stated staleness),
        // but a deleted one stops appearing at once: delivery is re-checked.
        std::fs::write(root.join("sub/new.txt"), "x").unwrap();
        std::fs::remove_file(root.join("sub/gone.txt")).unwrap();
        assert_eq!(names(cache.list(&root, "sub").await.unwrap()), ["keep.txt"]);
        // After the entry expires the directory is re-read and the new file appears.
        {
            let slot = cache.slot(&root, "sub").await;
            slot.lock().await.as_mut().unwrap().loaded_at = std::time::Instant::now() - super::INDEX_CACHE_TTL;
        }
        assert_eq!(names(cache.list(&root, "sub").await.unwrap()), ["keep.txt", "new.txt"]);
        // A type change is re-checked too: the file became a directory.
        std::fs::remove_file(root.join("sub/keep.txt")).unwrap();
        std::fs::create_dir(root.join("sub/keep.txt")).unwrap();
        assert_eq!(names(cache.list(&root, "sub").await.unwrap()), ["new.txt"]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_revoked_directory_stops_listing_even_while_cached() {
        use std::os::unix::fs::PermissionsExt;
        // Root lists regardless of mode bits, so the revocation cannot be shown.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let root = std::env::temp_dir().join(format!("koko-dir-revoked-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/secret-name.txt"), "x").unwrap();
        let cache = DirListingCache::default();
        assert_eq!(cache.list(&root, "sub").await.unwrap().len(), 1);
        std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o000)).unwrap();
        let refused = cache.list(&root, "sub").await;
        std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(refused.is_err(), "a cached listing must not outlive its listing permission");
        // Search delivery applies the same rule to the cached index.
        let indexes = FileIndexCache::default();
        let (files, _, _) = search(&indexes, &root, "secret-name", 12).await.unwrap();
        assert_eq!(files, ["sub/secret-name.txt"]);
        std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o000)).unwrap();
        let (files, folders, _) = search(&indexes, &root, "secret-name", 12).await.unwrap();
        std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(files.is_empty() && folders.is_empty(), "revoked ancestors hide searched paths too");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn search_delivery_drops_deleted_and_refused_paths_and_fills_the_limit() {
        let root = std::env::temp_dir().join(format!("koko-search-delivery-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        for name in ["main.rs", "main2.rs", ".env"] {
            std::fs::write(root.join(name), "x").unwrap();
        }
        let indexes = FileIndexCache::default();
        // The exact match leads; the refused env file never appears.
        let (files, _, _) = search(&indexes, &root, "main", 1).await.unwrap();
        assert_eq!(files, ["main.rs"]);
        let (files, _, _) = search(&indexes, &root, "env", 12).await.unwrap();
        assert!(files.is_empty(), "{files:?}");
        // Deleted after indexing: dropped, and the next match fills the limit.
        std::fs::remove_file(root.join("main.rs")).unwrap();
        let (files, _, _) = search(&indexes, &root, "main", 1).await.unwrap();
        assert_eq!(files, ["main2.rs"]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn directory_listing_cache_is_bounded_across_workspaces() {
        let cache = DirListingCache::default();
        for index in 0..MAX_DIR_SLOTS + 5 {
            cache.slot(std::path::Path::new(&format!("/workspace-{index}")), "sub").await;
        }
        assert_eq!(cache.slots.lock().await.len(), MAX_DIR_SLOTS);
    }

    #[test]
    fn a_new_panel_search_cancels_only_its_own_previous_search() {
        let searches = PanelSearches::default();
        let (one, two) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let first = searches.begin(one, "panel-a");
        let other_panel = searches.begin(one, "panel-b");
        let other_connection = searches.begin(two, "panel-a");
        let second = searches.begin(one, "panel-a");
        assert!(first.token().is_cancelled(), "the superseded search is cancelled");
        assert!(!second.token().is_cancelled());
        assert!(!other_panel.token().is_cancelled(), "other panels stay independent");
        assert!(!other_connection.token().is_cancelled(), "other connections stay independent");
        // The superseded guard ending must not unregister the live search.
        drop(first);
        let third = searches.begin(one, "panel-a");
        assert!(second.token().is_cancelled());
        assert!(!third.token().is_cancelled());
    }

    #[tokio::test]
    async fn content_search_streams_batches_and_skips_binary_large_and_refused_files() {
        let root = std::env::temp_dir().join(format!("koko-content-search-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&root).args(args).status().unwrap().success());
        git(&["init", "-q"]);
        std::fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(root.join("ignored.txt"), "needle in an ignored file\n").unwrap();
        std::fs::write(root.join("src/a.rs"), "let needle = 1;\nlet Needle = 2;\nneedles everywhere\n").unwrap();
        std::fs::write(root.join("src/b.rs"), "a needle here\n").unwrap();
        std::fs::write(root.join(".env"), "needle=secret\n").unwrap();
        std::fs::write(root.join("bin.dat"), b"needle\0binary\n").unwrap();
        std::fs::write(root.join("big.txt"), format!("needle\n{}", "x".repeat(1024 * 1024))).unwrap();
        std::fs::write(root.join("long.txt"), format!("{} {}\n", "y".repeat(300), "z".repeat(300))).unwrap();
        let indexes = FileIndexCache::default();

        // Batches of one match resume by cursor until done, in index order.
        let mut seen = Vec::new();
        let mut cursor = None;
        let (mut binary, mut large) = (0, 0);
        loop {
            let batch = super::search_content(&indexes, &root, "needle", false, false, 1, cursor.as_deref()).await.unwrap();
            binary += batch.skipped_binary;
            large += batch.skipped_large;
            seen.extend(batch.matches.iter().map(|m| (m.path.clone(), m.line)));
            cursor = batch.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(seen, [("src/a.rs".into(), 1), ("src/a.rs".into(), 2), ("src/a.rs".into(), 3), ("src/b.rs".into(), 1)]);
        assert_eq!((binary, large), (1, 1));

        // Case and whole word narrow the same search.
        let exact = super::search_content(&indexes, &root, "Needle", true, true, 100, None).await.unwrap();
        assert_eq!(exact.matches.len(), 1);
        assert_eq!((exact.matches[0].path.as_str(), exact.matches[0].line), ("src/a.rs", 2));
        assert_eq!(&exact.matches[0].text[exact.matches[0].match_start as usize..exact.matches[0].match_end as usize], "Needle");
        let word = super::search_content(&indexes, &root, "needle", false, true, 100, None).await.unwrap();
        assert_eq!(word.matches.len(), 3);

        // A match longer than the clipped line window stays in bounds.
        let long = super::search_content(&indexes, &root, &"z".repeat(300), false, false, 100, None).await.unwrap();
        assert_eq!(long.matches.len(), 1);
        assert!(long.matches[0].match_end as usize <= long.matches[0].text.encode_utf16().count());

        assert!(super::search_content(&indexes, &root, "  ", false, false, 100, None).await.is_err());
        assert!(super::search_content(&indexes, &root, "needle", false, false, 100, Some("nope")).await.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_folder_of_repositories_is_indexed_with_each_repository_s_ignores() {
        let root = std::env::temp_dir().join(format!("koko-files-group-{}", uuid::Uuid::now_v7()));
        let git = |dir: &std::path::Path, args: &[&str]| {
            assert!(std::process::Command::new("git").arg("-C").arg(dir).args(args).status().unwrap().success());
        };
        for member in ["api", "services/web"] {
            let dir = root.join(member);
            std::fs::create_dir_all(dir.join("target")).unwrap();
            git(&dir, &["init", "-q"]);
            std::fs::write(dir.join(".gitignore"), "target/\n").unwrap();
            std::fs::write(dir.join("main.rs"), "").unwrap();
            std::fs::write(dir.join("target/big.o"), "").unwrap();
        }
        std::fs::write(root.join("AGENTS.md"), "").unwrap();
        let files = super::list_uncached(&root).await.unwrap();
        assert_eq!(files, ["AGENTS.md", "api/.gitignore", "api/main.rs", "services/web/.gitignore", "services/web/main.rs"]);

        // The group folder itself a repository: nested repositories are listed, not skipped.
        git(&root, &["init", "-q"]);
        let mut files = super::list_uncached(&root).await.unwrap().to_vec();
        files.sort();
        assert_eq!(files, ["AGENTS.md", "api/.gitignore", "api/main.rs", "services/web/.gitignore", "services/web/main.rs"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_folder_walk_never_loops_through_a_directory_link_or_leaves_the_root() {
        let base = std::env::temp_dir().join(format!("koko-files-links-{}", uuid::Uuid::now_v7()));
        let root = base.join("project");
        let outside = base.join("outside");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("notes.txt"), "").unwrap();
        std::fs::write(root.join("sub/inner.txt"), "").unwrap();
        std::fs::write(outside.join("secret.txt"), "").unwrap();
        let link = |target: &std::path::Path, at: &std::path::Path| {
            #[cfg(windows)]
            junction::create(target, at).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, at).unwrap();
        };
        link(&root, &root.join("loop"));
        link(&outside, &root.join("escape"));
        link(&root.join("sub"), &root.join("alias"));
        let files = super::list_uncached(&root).await.unwrap();
        assert!(files.contains(&"notes.txt".to_string()), "{files:?}");
        assert_eq!(files.iter().filter(|file| file.ends_with("inner.txt")).count(), 1, "one real folder, listed once: {files:?}");
        assert!(!files.iter().any(|file| file.contains("loop") || file.contains("secret")), "{files:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn k11_resolve_returns_canonical_path_and_handle_guard_blocks_swaps_and_reparse_escapes() {
        let base = std::env::temp_dir().join(format!("koko-k11-test-{}", uuid::Uuid::now_v7()));
        let workspace = base.join("workspace");
        let outside = base.join("outside");
        std::fs::create_dir_all(workspace.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(workspace.join("sub/ok.txt"), "hello").unwrap();
        std::fs::write(workspace.join(".env"), "SECRET=1").unwrap();
        std::fs::write(outside.join("secret.txt"), "topsecret").unwrap();
        let canon_ws = std::fs::canonicalize(&workspace).unwrap();

        // 1. resolve() always returns the canonical path inside canon_root.
        let resolved = super::resolve(&workspace, "sub/ok.txt").unwrap();
        assert_eq!(resolved, canon_ws.join("sub/ok.txt"));

        // 2. open_verified_read rejects handles outside canon_root or targeting refused files.
        assert!(super::open_verified_read(&canon_ws, &outside.join("secret.txt")).is_err());
        assert!(super::open_verified_read(&canon_ws, &workspace.join(".env")).is_err());
        assert!(super::open_verified_read(&canon_ws, &canon_ws.join("sub/ok.txt")).is_ok());

        // 3. Swapping a workspace directory for a reparse point / symlink pointing outside or into .env is blocked.
        let link_dir = workspace.join("escape_dir");
        #[cfg(windows)]
        {
            junction::create(&outside, &link_dir).unwrap();
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &link_dir).unwrap();
        }
        assert!(super::resolve(&workspace, "escape_dir/secret.txt").is_err());
        assert!(read_file(&workspace, "escape_dir/secret.txt", 1024, None).await.is_err());
        assert!(write_file(&workspace, "escape_dir/secret.txt", "overwrite".into(), None).await.is_err());
        assert!(list_dir(&workspace, "escape_dir").await.is_err());
        assert_eq!(std::fs::read_to_string(outside.join("secret.txt")).unwrap(), "topsecret");

        // Swapping after resolution (passing an un-canonicalized path inside workspace) still fails at handle open.
        let swapped_target = canon_ws.join("escape_dir/secret.txt");
        assert!(super::open_verified_read(&canon_ws, &swapped_target).is_err());

        // Junction / symlink inside workspace targeting a refused credential folder (.ssh) is also refused on read/write/open.
        std::fs::create_dir_all(workspace.join(".ssh")).unwrap();
        std::fs::write(workspace.join(".ssh/id_rsa"), "PRIVATE").unwrap();
        let cred_link = workspace.join("alias_keys");
        #[cfg(windows)]
        junction::create(workspace.join(".ssh"), &cred_link).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(workspace.join(".ssh"), &cred_link).unwrap();
        assert!(read_file(&workspace, "alias_keys/id_rsa", 1024, None).await.is_err());
        assert!(write_file(&workspace, "alias_keys/id_rsa", "bad".into(), None).await.is_err());
        assert!(super::open_verified_read(&canon_ws, &canon_ws.join("alias_keys/id_rsa")).is_err());

        // Dangling junctions / symlinks and escaping entries are skipped without breaking `list_dir`.
        let gone_target = outside.join("gone");
        std::fs::create_dir_all(&gone_target).unwrap();
        let broken_link = workspace.join("broken_dir");
        #[cfg(windows)]
        junction::create(&gone_target, &broken_link).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&gone_target, &broken_link).unwrap();
        std::fs::remove_dir_all(&gone_target).unwrap();
        let entries = list_dir(&workspace, "").await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["sub"], "escaping/refused/broken links must be excluded: {names:?}");

        let _ = std::fs::remove_dir_all(&base);
    }

    fn zip_bytes(entries: &[(&str, u32, u32, u16)]) -> Vec<u8> {
        let mut directory = Vec::new();
        for (name, size, compressed, flags) in entries {
            let mut record = vec![0u8; 46];
            record[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
            record[8..10].copy_from_slice(&flags.to_le_bytes());
            record[20..24].copy_from_slice(&compressed.to_le_bytes());
            record[24..28].copy_from_slice(&size.to_le_bytes());
            record[28..30].copy_from_slice(&(name.len() as u16).to_le_bytes());
            directory.extend_from_slice(&record);
            directory.extend_from_slice(name.as_bytes());
        }
        let mut bytes = vec![0u8; 8];
        bytes.extend_from_slice(&directory);
        let mut end = vec![0u8; 22];
        end[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        end[8..10].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        end[10..12].copy_from_slice(&(entries.len() as u16).to_le_bytes());
        end[12..16].copy_from_slice(&(directory.len() as u32).to_le_bytes());
        end[16..20].copy_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&end);
        bytes
    }

    #[test]
    fn zip_container_gate_matches_the_pane() {
        for path in ["bundle.zip", "app.JAR", "site.war", "app.ear"] {
            assert!(super::is_zip_container(std::path::Path::new(path)), "{path}");
        }
        for path in ["book.docx", "book.epub", "src.tar", "photo.png", "zip"] {
            assert!(!super::is_zip_container(std::path::Path::new(path)), "{path}");
        }
    }

    #[test]
    fn zip_listing_shows_names_as_stored_and_extracts_nothing() {
        let base = std::env::temp_dir().join(format!("koko-zip-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("bundle.zip");
        std::fs::write(&path, zip_bytes(&[("../escape.txt", 10, 5, 0), ("docs/", 0, 0, 0), ("secret.txt", 3, 3, 1)])).unwrap();
        let mut file = std::fs::File::open(&path).unwrap();
        let listing = super::zip_listing(&mut file, std::fs::metadata(&path).unwrap().len()).unwrap();
        assert_eq!(listing.total_entries, 3);
        assert!(!listing.truncated);
        assert_eq!(listing.entries[0].name, "../escape.txt");
        assert_eq!(listing.entries[0].size, 10);
        assert!(listing.entries[1].directory);
        assert!(listing.entries[2].encrypted);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_listing_rejects_garbage_and_caps_long_directories() {
        let base = std::env::temp_dir().join(format!("koko-zip-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let garbage = base.join("garbage.zip");
        std::fs::write(&garbage, b"\0not a zip at all, just bytes").unwrap();
        let mut file = std::fs::File::open(&garbage).unwrap();
        assert!(super::zip_listing(&mut file, std::fs::metadata(&garbage).unwrap().len()).is_none());
        let names: Vec<String> = (0..600).map(|index| format!("file-{index}.txt")).collect();
        let entries: Vec<(&str, u32, u32, u16)> = names.iter().map(|name| (name.as_str(), 1, 1, 0)).collect();
        let many = base.join("many.zip");
        std::fs::write(&many, zip_bytes(&entries)).unwrap();
        let mut file = std::fs::File::open(&many).unwrap();
        let listing = super::zip_listing(&mut file, std::fs::metadata(&many).unwrap().len()).unwrap();
        assert_eq!(listing.entries.len(), super::MAX_ARCHIVE_ENTRIES_SHOWN);
        assert_eq!(listing.total_entries, 600);
        assert!(listing.truncated);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_listing_resolves_zip64_entry_sizes_and_rejects_a_bare_sentinel() {
        let base = std::env::temp_dir().join(format!("koko-zip-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let mut extra = Vec::new();
        extra.extend_from_slice(&0x0001u16.to_le_bytes());
        extra.extend_from_slice(&16u16.to_le_bytes());
        extra.extend_from_slice(&5_000_000_000u64.to_le_bytes());
        extra.extend_from_slice(&123u64.to_le_bytes());
        let mut record = vec![0u8; 46];
        record[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        record[20..24].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
        record[24..28].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
        record[28..30].copy_from_slice(&7u16.to_le_bytes());
        record[30..32].copy_from_slice(&(extra.len() as u16).to_le_bytes());
        let mut directory = record;
        directory.extend_from_slice(b"big.bin");
        directory.extend_from_slice(&extra);
        let mut bytes = vec![0u8; 8];
        bytes.extend_from_slice(&directory);
        let mut end = vec![0u8; 22];
        end[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        end[8..10].copy_from_slice(&1u16.to_le_bytes());
        end[10..12].copy_from_slice(&1u16.to_le_bytes());
        end[12..16].copy_from_slice(&(directory.len() as u32).to_le_bytes());
        end[16..20].copy_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&end);
        let path = base.join("big.zip");
        std::fs::write(&path, &bytes).unwrap();
        let mut file = std::fs::File::open(&path).unwrap();
        let listing = super::zip_listing(&mut file, std::fs::metadata(&path).unwrap().len()).unwrap();
        assert_eq!(listing.entries[0].size, 5_000_000_000);
        assert_eq!(listing.entries[0].compressed_size, 123);
        // The same sentinel with no extra field is malformed, not 4 GiB.
        let bare = base.join("bare.zip");
        std::fs::write(&bare, zip_bytes(&[("big.bin", 0xffff_ffff, 1, 0)])).unwrap();
        let mut file = std::fs::File::open(&bare).unwrap();
        assert!(super::zip_listing(&mut file, std::fs::metadata(&bare).unwrap().len()).is_none());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn zip_listing_neutralizes_control_and_direction_characters_in_names() {
        let base = std::env::temp_dir().join(format!("koko-zip-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("odd.zip");
        std::fs::write(&path, zip_bytes(&[("bad\nname\u{202e}txt", 1, 1, 0), ("docs\\", 0, 0, 0)])).unwrap();
        let mut file = std::fs::File::open(&path).unwrap();
        let listing = super::zip_listing(&mut file, std::fs::metadata(&path).unwrap().len()).unwrap();
        assert_eq!(listing.entries[0].name, "bad\u{fffd}name\u{fffd}txt");
        assert!(listing.entries[1].directory);
        let _ = std::fs::remove_dir_all(&base);
    }
}
