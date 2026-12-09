//! `koko settings check` and `koko settings recover`: the settings diagnosis and the
//! backup-and-reset recovery, run locally so they work while the daemon is down. The diagnosis
//! itself lives in the daemon (one implementation, shared with startup), so these commands hand
//! over to the `kokod` binary installed beside `koko` and pass its exit code through.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The daemon binary beside this executable, or on `PATH`.
pub fn find_kokod(exe: &Path, path_var: Option<OsString>) -> Option<PathBuf> {
    let name = format!("kokod{}", std::env::consts::EXE_SUFFIX);
    let sibling = exe.with_file_name(&name);
    if sibling.is_file() {
        return Some(sibling);
    }
    let path_var = path_var?;
    std::env::split_paths(&path_var).map(|dir| dir.join(&name)).find(|candidate| candidate.is_file())
}

fn kokod_args(recover: bool, yes: bool, json: bool, data_dir: Option<&Path>) -> Vec<OsString> {
    let mut args = vec![OsString::from(if recover { "--recover-settings" } else { "--check-settings" })];
    if recover && yes {
        args.push(OsString::from("--yes"));
    }
    if !recover && json {
        args.push(OsString::from("--json"));
    }
    if let Some(dir) = data_dir {
        args.push(OsString::from("--data-dir"));
        args.push(dir.as_os_str().to_os_string());
    }
    args
}

/// Run the local settings command and exit with the daemon binary's exit code.
pub fn run(recover: bool, yes: bool, json: bool, data_dir: Option<PathBuf>) -> ! {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("koko"));
    let Some(kokod) = find_kokod(&exe, std::env::var_os("PATH")) else {
        eprintln!(
            "could not find the kokod binary beside {} or on PATH. Run `kokod {} ` directly, or reinstall Koko.",
            exe.display(),
            if recover { "--recover-settings" } else { "--check-settings" }
        );
        std::process::exit(1);
    };
    match std::process::Command::new(&kokod).args(kokod_args(recover, yes, json, data_dir.as_deref())).status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("could not run {}: {error}", kokod.display());
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-settings-check-{label}-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_kokod(dir: &Path) -> PathBuf {
        let path = dir.join(format!("kokod{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&path, "").unwrap();
        path
    }

    #[test]
    fn the_sibling_daemon_binary_wins_over_path() {
        let dir = scratch("sibling");
        let other = scratch("other");
        let sibling = fake_kokod(&dir);
        fake_kokod(&other);
        let exe = dir.join(format!("koko{}", std::env::consts::EXE_SUFFIX));
        assert_eq!(find_kokod(&exe, Some(other.clone().into_os_string())), Some(sibling));
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(other).unwrap();
    }

    #[test]
    fn path_is_the_fallback_and_absence_is_none() {
        let dir = scratch("path");
        let on_path = fake_kokod(&dir);
        let exe = Path::new("/nowhere/koko");
        assert_eq!(find_kokod(exe, Some(dir.clone().into_os_string())), Some(on_path));
        assert_eq!(find_kokod(exe, Some(OsString::from("/nowhere"))), None);
        assert_eq!(find_kokod(exe, None), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn arguments_match_the_daemon_flags() {
        let dir = Path::new("/data");
        let args = kokod_args(true, true, false, Some(dir));
        assert_eq!(args, vec!["--recover-settings", "--yes", "--data-dir", "/data"].into_iter().map(OsString::from).collect::<Vec<_>>());
        let args = kokod_args(false, false, true, None);
        assert_eq!(args, vec!["--check-settings", "--json"].into_iter().map(OsString::from).collect::<Vec<_>>());
        let args = kokod_args(true, false, true, None);
        assert_eq!(args, vec!["--recover-settings"].into_iter().map(OsString::from).collect::<Vec<_>>(), "json belongs to check only");
    }
}
