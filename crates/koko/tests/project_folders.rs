//! The `koko projects folders` commands against a scratch daemon (#997). They never start a
//! real harness and keep all data outside the user's normal Koko directory.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use koko_client::{Client, Endpoint};
use serde_json::{Value, json};

struct ScratchDaemon {
    root: PathBuf,
    process: Option<Child>,
}

impl ScratchDaemon {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("koko-folders-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("project")).unwrap();
        Self { root, process: None }
    }

    async fn start(&mut self) -> Client {
        let data = self.root.join("data");
        let _ = std::fs::remove_file(data.join("daemon.port"));
        let log = std::fs::File::create(self.root.join("daemon.log")).unwrap();
        let process = Command::new(env!("CARGO_BIN_EXE_kokod"))
            .arg("--data-dir")
            .arg(&data)
            .args(["--port", "0", "--bind", "127.0.0.1"])
            // These daemons run with the developer's real home folder: never let one install an SDK there.
            .env("KOKO_CURSOR_AUTO_UPDATE", "0")
            .env_remove("KOKO_URL")
            .env_remove("KOKO_TOKEN")
            .env_remove("KOKO_ADVERTISE_URL")
            .stdin(Stdio::null())
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .unwrap();
        self.process = Some(process);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(status) = self.process.as_mut().unwrap().try_wait().unwrap() {
                panic!("scratch daemon exited {status}: {}", std::fs::read_to_string(self.root.join("daemon.log")).unwrap_or_default());
            }
            if let (Ok(port), Ok(token)) =
                (std::fs::read_to_string(data.join("daemon.port")), std::fs::read_to_string(data.join("daemon.token")))
            {
                let endpoint = Endpoint { url: format!("ws://127.0.0.1:{}/ws", port.trim()), token: token.trim().to_owned() };
                if let Ok(client) = Client::connect(&endpoint).await {
                    return client;
                }
            }
            assert!(tokio::time::Instant::now() < deadline, "scratch daemon did not become ready");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn stop(&mut self) {
        if let Some(mut process) = self.process.take() {
            let _ = process.kill();
            let _ = process.wait();
        }
    }

    /// Run a `koko` subcommand against this daemon and parse its JSON output.
    fn cli(&self, args: &[&str]) -> Value {
        let output = self.run(args);
        assert!(output.status.success(), "CLI failed: {}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    }

    fn run(&self, args: &[&str]) -> std::process::Output {
        Command::new(env!("CARGO_BIN_EXE_koko"))
            .arg("--data-dir")
            .arg(self.root.join("data"))
            .args(args)
            .env_remove("KOKO_URL")
            .env_remove("KOKO_TOKEN")
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }
}

impl Drop for ScratchDaemon {
    fn drop(&mut self) {
        self.stop();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn call(client: &Client, method: &str, params: Value) -> Value {
    tokio::time::timeout(Duration::from_secs(15), client.call_raw(method, params))
        .await
        .unwrap_or_else(|_| panic!("{method} timed out"))
        .unwrap_or_else(|error| panic!("{method}: {error}"))
}

#[tokio::test]
async fn folders_are_added_narrowed_and_removed_from_the_command_line() {
    let mut daemon = ScratchDaemon::new();
    let client = daemon.start().await;
    let (api, specs) = (daemon.root.join("services/api"), daemon.root.join("design/specs"));
    for dir in [&api, &specs] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let init = Command::new("git").arg("-C").arg(&api).args(["init", "-q", "-b", "main"]).output().unwrap();
    assert!(init.status.success());
    let project = call(&client, "projects.add", json!({ "path": daemon.root.join("project"), "name": "Folders test" })).await;
    let project_id = project["id"].as_str().unwrap().to_owned();
    let text = |path: &PathBuf| path.to_string_lossy().into_owned();

    // A Git checkout defaults to read and write, a plain folder to read only.
    let added = daemon.cli(&["--json", "projects", "folders", "add", &project_id, &text(&api), &text(&specs)]);
    let access = |folders: &Value| -> Vec<(String, String)> {
        folders
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["alias"].as_str().unwrap().to_owned(), f["access"].as_str().unwrap().to_owned()))
            .collect()
    };
    assert_eq!(access(&added), [("api".into(), "read_write".into()), ("specs".into(), "read_only".into())]);

    // Adding the same folder again changes nothing and says why.
    let again = daemon.run(&["projects", "folders", "add", &project_id, &text(&api)]);
    assert!(!again.status.success());
    assert!(String::from_utf8_lossy(&again.stderr).contains("Nothing was added"), "{}", String::from_utf8_lossy(&again.stderr));

    let widened = daemon.cli(&["--json", "projects", "folders", "access", &project_id, "SPECS", "read-write"]);
    assert_eq!(access(&widened)[1], ("specs".into(), "read_write".into()));
    let removed = daemon.cli(&["--json", "projects", "roots", "remove", &project_id, "api"]);
    assert_eq!(access(&removed), [("specs".into(), "read_write".into())]);
    assert!(api.is_dir(), "removing a folder never touches its files");
    let listed = daemon.cli(&["--json", "projects", "folders", "list", &project_id]);
    assert_eq!(access(&listed), access(&removed));

    let unknown = daemon.run(&["projects", "folders", "remove", &project_id, "web"]);
    assert!(String::from_utf8_lossy(&unknown.stderr).contains("Folders: specs."), "{}", String::from_utf8_lossy(&unknown.stderr));
}
