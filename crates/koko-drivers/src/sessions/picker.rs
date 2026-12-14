use super::*;
use crate::AgentDriver;
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Mutex, Weak};
use std::time::SystemTime;
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{Instant, timeout};

const FILE_SCOPES: usize = 12;
const CODEX_SCOPES: usize = 4;
const CODEX_IDLE: Duration = Duration::from_secs(15);
const CODEX_MAX_AGE: Duration = Duration::from_secs(60);
const LIST_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_SUMMARIES: usize = 8_192;

type Scope<'a> = (Option<ProjectId>, &'a str);
type Slot<T> = Arc<AsyncMutex<T>>;

#[derive(Default)]
pub struct Picker {
    files: Pool<FileSnapshot>,
    codex: Pool<CodexSlot>,
}

impl Picker {
    pub async fn list(
        &self,
        driver: &dyn AgentDriver,
        context: &ProbeContext,
        scope: (Option<ProjectId>, &str),
        cursor: Option<&str>,
        query: &str,
    ) -> Result<SessionsListResult> {
        let kind = driver.kind();
        if !driver.uses_session_picker_cache() {
            return driver.list_sessions(context, cursor, query).await;
        }
        timeout(LIST_TIMEOUT, async {
            match kind {
                ProviderKind::ClaudeCode | ProviderKind::Pi | ProviderKind::Omp => {
                    self.file_page(kind, context, scope, cursor, query).await
                }
                ProviderKind::Codex => self.codex_page(context, scope, cursor, query).await,
                _ => driver.list_sessions(context, cursor, query).await,
            }
        })
        .await
        .map_err(|_| DriverError::Protocol("Reading saved sessions timed out. Refresh and try again.".into()))?
    }

    async fn file_page(
        &self,
        kind: ProviderKind,
        context: &ProbeContext,
        scope: Scope<'_>,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<SessionsListResult> {
        let root = if kind == ProviderKind::ClaudeCode { claude::root(context)? } else { pi::root(kind, context)? };
        let key = Key::new(kind, context, scope, &root, Vec::new());
        let slot = self.files.slot(key, FILE_SCOPES, cursor.is_some())?;
        let mut snapshot = slot.lock_owned().await;
        let (context, cursor, query) = (context.clone(), cursor.map(str::to_owned), query.to_owned());
        tokio::task::spawn_blocking(move || snapshot.page(&root, kind, &context, cursor.as_deref(), &query))
            .await
            .map_err(|error| DriverError::Other(error.into()))?
    }

    async fn codex_page(&self, context: &ProbeContext, scope: Scope<'_>, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
        let (key, cmd) = codex_command(context, scope)?;
        let slot = self.codex.slot(key, CODEX_SCOPES, cursor.is_some())?;
        let mut state = slot.lock().await;
        let tag = cursor_tag(state.id, query);
        let cursor = cursor.map(|cursor| read_cursor(cursor, &tag)).transpose()?;
        let warm = state.helper.take().filter(|helper| !helper.expired());
        let (mut helper, retry) = match warm {
            Some(helper) => (helper, Some(cmd)),
            None => (CodexHelper::start(cmd).await?, None),
        };
        let new_helper = retry.is_none();
        let result = codex::list_with(&mut helper.rpc, context, cursor, query).await;
        let (mut result, new_helper) = match (result, retry) {
            (Err(DriverError::ProcessExited(_) | DriverError::Io(_)), Some(cmd)) => {
                drop(helper);
                helper = CodexHelper::start(cmd).await?;
                (codex::list_with(&mut helper.rpc, context, cursor, query).await?, true)
            }
            (other, _) => (other?, new_helper),
        };
        result.next_cursor = result.next_cursor.map(|cursor| format!("{tag}:{cursor}"));
        helper.used = Instant::now();
        if new_helper {
            tokio::spawn(reap_helper(Arc::downgrade(&slot), helper.id, helper.deadline()));
        }
        state.helper = Some(helper);
        Ok(result)
    }
}

struct Pool<T>(Mutex<Vec<(Key, Slot<T>)>>);

impl<T> Default for Pool<T> {
    fn default() -> Self {
        Self(Mutex::new(Vec::new()))
    }
}

impl<T: Default> Pool<T> {
    fn slot(&self, key: Key, limit: usize, continuation: bool) -> Result<Slot<T>> {
        let mut slots = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let slot = if let Some(index) = slots.iter().position(|(current, _)| *current == key) {
            slots.remove(index).1
        } else {
            if continuation {
                return Err(stale_cursor());
            }
            if slots.len() == limit {
                let index = slots
                    .iter()
                    .position(|(_, slot)| Arc::strong_count(slot) == 1)
                    .ok_or_else(|| DriverError::Protocol("Too many saved session lists are in progress. Refresh and try again.".into()))?;
                slots.remove(index);
            }
            Arc::new(AsyncMutex::new(T::default()))
        };
        slots.push((key, slot.clone()));
        Ok(slot)
    }
}

#[derive(PartialEq, Eq)]
struct Key {
    digest: [u8; 32],
    launch_files: Vec<Option<Stamp>>,
}

impl Key {
    fn new(
        kind: ProviderKind,
        context: &ProbeContext,
        (project, account): Scope<'_>,
        path: &Path,
        launch_files: Vec<Option<Stamp>>,
    ) -> Self {
        let mut digest = Sha256::new();
        let mut field = |value: &OsStr| {
            let bytes = value.as_encoded_bytes();
            digest.update(bytes.len().to_le_bytes());
            digest.update(bytes);
        };
        field(kind.as_str().as_ref());
        field(account.as_ref());
        field(project.map(|id| id.to_string()).unwrap_or_default().as_ref());
        field(path.as_os_str());
        field(context.binary.as_deref().unwrap_or(Path::new("")).as_os_str());
        field(context.cwd.as_deref().unwrap_or(Path::new("")).as_os_str());
        if kind == ProviderKind::Codex {
            let cwd = std::env::current_dir().unwrap_or_default();
            field(cwd.as_os_str());
            let mut inherited: Vec<_> = std::env::vars_os().collect();
            inherited.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            for (name, value) in inherited {
                field(&name);
                field(&value);
            }
        }
        field(OsStr::new(""));
        for (name, value) in &context.env {
            field(name.as_ref());
            field(value.as_ref());
        }
        Self { digest: digest.finalize().into(), launch_files }
    }
}

#[derive(PartialEq, Eq)]
struct Stamp {
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
    len: u64,
}

impl Stamp {
    fn of(metadata: std::fs::Metadata) -> Self {
        Self { modified: metadata.modified().ok(), created: metadata.created().ok(), len: metadata.len() }
    }

    fn file(path: &Path) -> Option<Self> {
        std::fs::symlink_metadata(path).ok().filter(|metadata| metadata.is_file()).map(Self::of)
    }

    fn directory(path: &Path, root: &Path) -> Option<Self> {
        let metadata = if path == root { std::fs::metadata(path) } else { std::fs::symlink_metadata(path) };
        metadata.ok().filter(|metadata| metadata.is_dir()).map(Self::of)
    }

    fn target(path: &Path) -> Option<Self> {
        std::fs::metadata(path).ok().map(Self::of)
    }
}

fn cursor_tag(id: Uuid, query: &str) -> String {
    let mut hash = DefaultHasher::new();
    query.hash(&mut hash);
    format!("{id}:{:016x}", hash.finish())
}

fn read_cursor<'a>(cursor: &'a str, tag: &str) -> Result<&'a str> {
    cursor.strip_prefix(tag).and_then(|value| value.strip_prefix(':')).ok_or_else(stale_cursor)
}

#[derive(Default)]
struct FileSnapshot {
    generation: Uuid,
    directories: Vec<(PathBuf, Option<Stamp>)>,
    files: Vec<FileEntry>,
    summary_count: usize,
    #[cfg(test)]
    walks: usize,
    #[cfg(test)]
    parses: usize,
}

struct FileEntry {
    path: PathBuf,
    stamp: Option<Stamp>,
    summary: Option<Option<SavedSession>>,
}

impl FileSnapshot {
    fn refresh(&mut self, root: &Path) -> Result<()> {
        let mut changed =
            self.directories.is_empty() || self.directories.iter().any(|(path, stamp)| Stamp::directory(path, root) != *stamp);
        if changed {
            let mut dirs = Vec::new();
            let paths = discover_jsonl(root, usize::MAX, |path| dirs.push((path.to_path_buf(), Stamp::directory(path, root))))?;
            let mut previous: HashMap<_, _> = self.files.drain(..).map(|entry| (entry.path, (entry.stamp, entry.summary))).collect();
            self.files = paths
                .into_iter()
                .map(|path| {
                    let (stamp, summary) = previous.remove(&path).unwrap_or_default();
                    FileEntry { path, stamp, summary }
                })
                .collect();
            self.directories = dirs;
            self.summary_count = self.files.iter().filter(|entry| entry.summary.is_some()).count();
            #[cfg(test)]
            {
                self.walks += 1;
            }
        }
        for entry in &mut self.files {
            let stamp = Stamp::file(&entry.path);
            if stamp != entry.stamp {
                entry.stamp = stamp;
                self.summary_count -= usize::from(entry.summary.take().is_some());
                changed = true;
            }
        }
        if changed {
            self.files.sort_unstable_by(|a, b| {
                let modified = |entry: &FileEntry| entry.stamp.as_ref().and_then(|stamp| stamp.modified);
                modified(b).cmp(&modified(a)).then_with(|| a.path.cmp(&b.path))
            });
            self.generation = Uuid::new_v4();
        }
        Ok(())
    }

    fn page(
        &mut self,
        root: &Path,
        kind: ProviderKind,
        context: &ProbeContext,
        cursor: Option<&str>,
        query: &str,
    ) -> Result<SessionsListResult> {
        if cursor.is_none() {
            self.refresh(root)?;
        }
        let tag = cursor_tag(self.generation, query);
        let start = offset(cursor.map(|cursor| read_cursor(cursor, &tag)).transpose()?)?;
        let mut result = SessionsListResult::default();
        let file_count = self.files.len();
        for (index, entry) in self.files.iter_mut().enumerate().skip(start) {
            if entry.stamp.is_none() {
                continue;
            }
            let parsed;
            let summary = if let Some(summary) = &entry.summary {
                summary.as_ref()
            } else {
                #[cfg(test)]
                {
                    self.parses += 1;
                }
                // A file not yet read must still belong to this cursor's snapshot.
                if cursor.is_some() && Stamp::file(&entry.path) != entry.stamp {
                    return Err(stale_cursor());
                }
                let records = match metadata_lines(&entry.path) {
                    Ok(records) => records,
                    Err(_) => continue,
                };
                parsed = if kind == ProviderKind::ClaudeCode {
                    claude::summary(&entry.path, &records)
                } else {
                    pi::summary(kind, &entry.path, &records)
                };
                if self.summary_count < MAX_SUMMARIES {
                    self.summary_count += 1;
                    entry.summary.insert(parsed).as_ref()
                } else {
                    parsed.as_ref()
                }
            };
            if let Some(summary) = summary.filter(|summary| matches_cwd(summary, context) && matches_query(summary, query)) {
                result.sessions.push(summary.clone());
            }
            if result.sessions.len() == PAGE_SIZE {
                result.next_cursor = (index + 1 < file_count).then(|| format!("{tag}:{}", index + 1));
                break;
            }
        }
        Ok(result)
    }
}

struct CodexSlot {
    id: Uuid,
    helper: Option<CodexHelper>,
}

impl Default for CodexSlot {
    fn default() -> Self {
        Self { id: Uuid::new_v4(), helper: None }
    }
}

struct CodexHelper {
    id: Uuid,
    started: Instant,
    used: Instant,
    rpc: ReadRpc,
}

impl CodexHelper {
    async fn start(cmd: Command) -> Result<Self> {
        let started = Instant::now();
        let rpc = codex::start(cmd).await?;
        Ok(Self { id: Uuid::new_v4(), started, used: Instant::now(), rpc })
    }

    fn deadline(&self) -> Instant {
        (self.started + CODEX_MAX_AGE).min(self.used + CODEX_IDLE)
    }

    fn expired(&self) -> bool {
        Instant::now() >= self.deadline()
    }
}

async fn reap_helper(slot: Weak<AsyncMutex<CodexSlot>>, id: Uuid, mut deadline: Instant) {
    loop {
        tokio::time::sleep_until(deadline).await;
        let Some(slot) = slot.upgrade() else { return };
        let mut state = slot.lock().await;
        let Some(helper) = state.helper.as_ref().filter(|helper| helper.id == id) else { return };
        if helper.expired() {
            state.helper = None;
            return;
        }
        deadline = helper.deadline();
    }
}

fn codex_command(context: &ProbeContext, scope: Scope<'_>) -> Result<(Key, Command)> {
    let cmd = command(ProviderKind::Codex, context)?;
    let binary = Path::new(cmd.as_std().get_program());
    let cwd = context.cwd.clone().map(Ok).unwrap_or_else(std::env::current_dir)?;
    let mut marks = vec![
        Stamp::target(binary),
        Stamp::directory(&cwd, &cwd).map(|mut stamp| {
            stamp.modified = None;
            stamp.len = 0;
            stamp
        }),
    ];
    if let Some(home) = env(context, "CODEX_HOME").map(PathBuf::from).or_else(|| home(context).ok().map(|home| home.join(".codex"))) {
        let home = cwd.join(home);
        marks.extend([Stamp::target(&home.join("config.toml")), Stamp::target(&home.join("auth.json"))]);
    }
    marks.extend(cwd.ancestors().map(|parent| Stamp::target(&parent.join(".codex/config.toml"))));
    Ok((Key::new(ProviderKind::Codex, context, scope, binary, marks), cmd))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_session(kind: ProviderKind, path: &Path, id: &str, cwd: &Path, name: &str, seconds: u64) {
        let record = match kind {
            ProviderKind::ClaudeCode => json!({"type":"user","cwd":cwd,"sessionId":id,"message":{"content":name}}),
            _ => json!({"type":"session","cwd":cwd,"id":id}),
        };
        std::fs::write(path, format!("{record}\n{}\n", json!({"type":"title","title":name}))).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn jsonl_search_pages_refresh_and_reuses_file_work() {
        for kind in [ProviderKind::ClaudeCode, ProviderKind::Pi, ProviderKind::Omp] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("sessions");
            let nested = root.join("workspace");
            std::fs::create_dir_all(&nested).unwrap();
            let cwd = temp.path().join("project");
            let other = temp.path().join("project-other");
            let context = ProbeContext { cwd: Some(cwd.clone()), ..Default::default() };
            for n in 0..56 {
                let id = format!("s{n:02}");
                let dir = if n == 55 { &other } else { &cwd };
                let name = match n {
                    0 => "Task unique-headline!",
                    30 => "Task unique-detail!",
                    _ => "Task",
                };
                write_session(kind, &nested.join(format!("{id}.jsonl")), &id, dir, name, 1_000 + n);
            }
            let mut snapshot = FileSnapshot::default();
            let first = snapshot.page(&root, kind, &context, None, "").unwrap();
            let cursor = first.next_cursor.as_deref();
            assert_eq!(first.sessions.len(), PAGE_SIZE);
            assert_eq!(first.sessions[0].id, "s54");
            assert!(snapshot.page(&root, kind, &context, cursor, "task").is_err());
            let second = snapshot.page(&root, kind, &context, cursor, "").unwrap();
            assert_eq!(second.sessions.into_iter().map(|s| s.id).collect::<Vec<_>>(), ["s04", "s03", "s02", "s01", "s00"]);
            for (query, expected) in [("tAsK unique-headline!", "s00"), ("unique-detail!", "s30")] {
                let found = snapshot.page(&root, kind, &context, None, query).unwrap();
                assert_eq!(found.sessions.into_iter().map(|s| s.id).collect::<Vec<_>>(), [expected]);
            }
            assert_eq!((snapshot.walks, snapshot.parses), (1, 56));
            println!("{kind}: first page, next page, two searches: {} walk, {} metadata reads", snapshot.walks, snapshot.parses);

            write_session(kind, &nested.join("s00.jsonl"), "s00", &cwd, "Renamed session", 2_000);
            let refreshed = snapshot.page(&root, kind, &context, None, "").unwrap();
            assert_eq!(refreshed.sessions[0].title, "Renamed session");
            assert_eq!((snapshot.walks, snapshot.parses), (1, 57));
            assert!(snapshot.page(&root, kind, &context, cursor, "").is_err());
            std::fs::remove_file(nested.join("s54.jsonl")).unwrap();
            let new_dir = root.join("another");
            std::fs::create_dir(&new_dir).unwrap();
            write_session(kind, &new_dir.join("added.jsonl"), "added", &cwd, "New file", 3_000);
            let refreshed = snapshot.page(&root, kind, &context, None, "").unwrap();
            assert_eq!(refreshed.sessions[0].id, "added");
            assert!(!refreshed.sessions.iter().any(|s| s.id == "s54"));
            assert_eq!((snapshot.walks, snapshot.parses), (2, 58));
        }
    }

    #[tokio::test]
    async fn file_picker_coalesces_cold_scans_and_keeps_cursors_scoped() {
        let temp = tempfile::tempdir().unwrap();
        let agent = temp.path().join("sessions");
        std::fs::create_dir(&agent).unwrap();
        for n in 0..51 {
            write_session(ProviderKind::Pi, &agent.join(format!("{n}.jsonl")), &format!("s{n}"), temp.path(), "Task", 1_000 + n);
        }
        let context = ProbeContext {
            env: [("PI_CODING_AGENT_DIR".into(), temp.path().display().to_string()), ("OMP_PROFILE".into(), String::new())].into(),
            ..Default::default()
        };
        let picker = Picker::default();
        let pi = crate::pi::PiDriver::pi();
        let omp = crate::pi::PiDriver::omp();
        let scope = (Some(Uuid::new_v4()), "alpha");
        let (a, b) = tokio::join!(picker.list(&pi, &context, scope, None, ""), picker.list(&pi, &context, scope, None, ""));
        let a = a.unwrap();
        let b = b.unwrap();
        let cursor = a.next_cursor.as_deref();
        assert!(cursor.is_some());
        assert_eq!(a.next_cursor, b.next_cursor);
        assert!(picker.list(&pi, &context, (scope.0, "beta"), cursor, "").await.is_err());
        assert!(picker.list(&pi, &context, (Some(Uuid::new_v4()), scope.1), cursor, "").await.is_err());
        assert!(picker.list(&omp, &context, scope, cursor, "").await.is_err());
        assert!(Picker::default().list(&pi, &context, scope, cursor, "").await.is_err());

        write_session(ProviderKind::Pi, &agent.join("0.jsonl"), "s0", temp.path(), "Changed before loading", 5_000);
        assert!(picker.list(&pi, &context, scope, cursor, "").await.is_err());
        let refreshed = picker.list(&pi, &context, scope, None, "").await.unwrap();
        assert_eq!(refreshed.sessions[0].title, "Changed before loading");
    }

    fn codex_fixture(root: &Path) -> ProbeContext {
        std::fs::write(root.join("name"), "Original").unwrap();
        ProbeContext {
            binary: Some(crate::test_process::binary().to_path_buf()),
            cwd: Some(root.to_path_buf()),
            env: [
                ("CODEX_HOME".into(), root.display().to_string()),
                ("KOKO_TEST_CODEX_NAME".into(), root.join("name").display().to_string()),
                ("KOKO_TEST_CODEX_TRACE".into(), root.join("trace").display().to_string()),
            ]
            .into(),
        }
    }

    #[tokio::test]
    async fn codex_paging_search_refresh_and_concurrency_start_one_helper() {
        let root = tempfile::tempdir().unwrap();
        let context = codex_fixture(root.path());
        let picker = Picker::default();
        let driver = crate::codex::CodexDriver;
        let scope = (None, "alpha");
        let (first, second) =
            tokio::join!(picker.list(&driver, &context, scope, None, ""), picker.list(&driver, &context, scope, None, ""));
        let first = first.unwrap();
        let cursor = first.next_cursor.as_deref();
        assert_eq!(first.sessions.len(), PAGE_SIZE);
        assert_eq!(first.next_cursor, second.unwrap().next_cursor);
        assert!(picker.list(&driver, &context, (None, "beta"), cursor, "").await.is_err());
        assert!(picker.list(&driver, &context, scope, cursor, "different query").await.is_err());
        let older = picker.list(&driver, &context, scope, cursor, "").await.unwrap();
        assert_eq!(older.sessions[0].id, "older");
        std::fs::write(root.path().join("name"), "Updated").unwrap();
        let refreshed = picker.list(&driver, &context, scope, None, "updated").await.unwrap();
        assert_eq!(refreshed.sessions[0].title, "Updated");
        let trace = std::fs::read_to_string(root.path().join("trace")).unwrap();
        assert_eq!(trace.lines().collect::<Vec<_>>(), ["initialize", "list", "list", "list", "list"]);
        println!("Codex: four lists, one app-server initialization");

        std::fs::write(root.path().join("auth.json"), "{}").unwrap();
        assert!(picker.list(&driver, &context, scope, cursor, "").await.is_err());
        let refreshed = picker.list(&driver, &context, scope, None, "").await.unwrap();
        assert_ne!(first.next_cursor, refreshed.next_cursor);
        std::fs::write(root.path().join("name"), "exit").unwrap();
        let recovered = picker.list(&driver, &context, scope, None, "").await.unwrap();
        assert_eq!(recovered.sessions[0].title, "Recovered");
        let trace = std::fs::read_to_string(root.path().join("trace")).unwrap();
        assert_eq!(trace.lines().filter(|line| *line == "initialize").count(), 3);
    }

    #[tokio::test]
    async fn codex_times_out_a_wedged_helper_and_reaps_an_idle_replacement() {
        let root = tempfile::tempdir().unwrap();
        let context = codex_fixture(root.path());
        let picker = Picker::default();
        let driver = crate::codex::CodexDriver;
        let scope = (None, "alpha");
        picker.list(&driver, &context, scope, None, "").await.unwrap();
        let (key, _) = codex_command(&context, scope).unwrap();
        let slot = picker.codex.slot(key, CODEX_SCOPES, true).unwrap();
        let child = slot.lock().await.helper.as_ref().unwrap().rpc.child.clone();
        std::fs::write(root.path().join("name"), "hang").unwrap();
        tokio::time::pause();
        let mut request = std::pin::pin!(picker.list(&driver, &context, scope, None, ""));
        assert!(futures::poll!(request.as_mut()).is_pending());
        tokio::time::advance(LIST_TIMEOUT + Duration::from_secs(1)).await;
        let error = request.await.unwrap_err();
        assert!(error.to_string().contains("timed out"));
        tokio::time::resume();
        assert!(timeout(Duration::from_secs(3), child.wait()).await.is_ok());

        std::fs::write(root.path().join("name"), "Available").unwrap();
        let recovered = picker.list(&driver, &context, scope, None, "").await.unwrap();
        assert_eq!(recovered.sessions[0].title, "Available");
        let child = slot.lock().await.helper.as_ref().unwrap().rpc.child.clone();
        tokio::time::pause();
        tokio::time::advance(CODEX_IDLE + Duration::from_secs(1)).await;
        tokio::time::resume();
        assert!(timeout(Duration::from_secs(3), child.wait()).await.is_ok());
        assert!(slot.lock().await.helper.is_none());
    }
}
