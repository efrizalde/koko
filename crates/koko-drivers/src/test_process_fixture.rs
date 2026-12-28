use std::io::{BufRead, Write};

fn json_string(value: &str) -> String {
    let mut out = String::from("\"");
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn main() {
    // A stand-in for `claude --version`: the answer is the text of the file beside this binary with the extension `version`.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        if let Ok(version) = std::env::current_exe().map(|exe| exe.with_extension("version")).and_then(std::fs::read_to_string) {
            println!("{}", version.trim());
        }
        return;
    }
    if let Ok(model) = std::env::var("FIXTURE_REPLY_MODEL") {
        let args: Vec<_> = std::env::args().skip(1).collect();
        assert!(args.windows(2).any(|pair| pair == ["--model", model.as_str()]));
        for flag in ["--print", "--no-session", "--no-tools", "--no-extensions", "--no-context-files"] {
            assert!(args.iter().any(|arg| arg == flag));
        }
        assert_eq!(std::io::read_to_string(std::io::stdin()).unwrap(), "Example preview");
        println!(r#"["Show changes","Run tests"]"#);
        return;
    }
    if std::env::var_os("FIXTURE_OMP").is_some() {
        omp();
        return;
    }
    if let Some(trace) = std::env::var_os("FIXTURE_CODEX_TRACE") {
        codex(trace);
        return;
    }
    if std::env::var_os("FIXTURE_SLEEP").is_some() {
        std::thread::sleep(std::time::Duration::from_secs(30));
        return;
    }
    if let Some(status) = std::env::var_os("FIXTURE_CLAUDE_AUTH_STATUS") {
        println!("{}", status.to_string_lossy());
        return;
    }
    if std::env::var_os("FIXTURE_CLAUDE_CATALOG").is_some() {
        assert!(std::env::args().any(|arg| arg == "--strict-mcp-config"));
        let _ = std::io::stdin().lock().lines().next();
        println!(
            r#"{{"type":"control_response","response":{{"subtype":"success","request_id":"koko-model-catalog","response":{{"models":[{{"value":"opus","displayName":"Opus"}}]}}}}}}"#
        );
        return;
    }
    if let Some(usage) = std::env::var_os("FIXTURE_CLAUDE_USAGE") {
        if cfg!(windows) {
            let args = std::env::args().collect::<Vec<_>>();
            assert!(args.iter().any(|arg| arg == "--strict-mcp-config"));
            assert!(args.windows(2).any(|pair| pair == ["--settings", r#"{"disableAllHooks":true}"#]));
        }
        // Proof this process started at all, for probes that must start nothing.
        if let Some(marker) = std::env::var_os("FIXTURE_CLAUDE_USAGE_MARKER") {
            let _ = std::fs::write(marker, "started");
        }
        let mut stdout = std::io::stdout().lock();
        let _ = std::io::stdin().lock().lines().next();
        let mode = usage.to_string_lossy().into_owned();
        let result = match mode.as_str() {
            "limits" | "limits_slow_exit" => "Current session: 7% used · resets Sep 16 at 7:30pm (UTC)\nCurrent week (all models): 11% used",
            "signed_out" => "Please run /login to use Claude Code",
            "expired" => "OAuth token expired; start a Claude Code session to refresh the login",
            _ => "Claude Code returned no quota windows",
        };
        writeln!(stdout, "{{\"type\":\"result\",\"result\":{}}}", json_string(result)).unwrap();
        stdout.flush().unwrap();
        if mode == "limits_slow_exit" {
            // Still saving after answering: the exit marker lands only if the caller
            // lets this process finish instead of stopping it at the result.
            std::thread::sleep(std::time::Duration::from_millis(400));
            if let Some(marker) = std::env::var_os("FIXTURE_CLAUDE_USAGE_EXIT_MARKER") {
                let _ = std::fs::write(marker, "finished");
            }
        }
        return;
    }
    if std::env::var_os("FIXTURE_ECHO").is_none() {
        let args = std::env::args().skip(1).map(|a| json_string(&a)).collect::<Vec<_>>();
        std::fs::write("argv.tmp", format!("[{}]", args.join(","))).unwrap();
        std::fs::rename("argv.tmp", "argv.json").unwrap();
        let env = [
            "CLAUDE_CODE_ARTIFACT",
            "CLAUDE_CODE_ARTIFACT_AUTO_OPEN",
            "CLAUDE_CODE_ENABLE_TODO_TOOLS",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
            "MCP_CONNECTION_NONBLOCKING",
        ]
        .map(|key| format!("{}:{}", json_string(key), json_string(&std::env::var(key).unwrap_or_default())));
        std::fs::write("env.tmp", format!("{{{}}}", env.join(","))).unwrap();
        std::fs::rename("env.tmp", "env.json").unwrap();
        for line in std::io::stdin().lock().lines() {
            if line.is_err() {
                break;
            }
        }
    } else {
        let mut stdout = std::io::stdout().lock();
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if writeln!(stdout, "{line}").and_then(|_| stdout.flush()).is_err() {
                break;
            }
        }
    }
}

fn omp() {
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{}", r#"{"type":"agent_end","isTerminal":true}"#).unwrap();
    stdout.flush().unwrap();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let id = line.split("\"id\":\"").nth(1).unwrap().split('"').next().unwrap();
        let (command, data) = if line.contains("\"type\":\"get_branch_messages\"") {
            ("get_branch_messages", r#"{"messages":[{"entryId":"entry-1"}]}"#)
        } else if line.contains("\"type\":\"get_state\"") {
            ("get_state", r#"{"hasPendingAsyncWork":false}"#)
        } else {
            assert!(line.contains("\"type\":\"get_messages\""));
            (
                "get_messages",
                r#"{"messages":[{"role":"custom","customType":"async-result","content":"<system-notice>\nBackground job bg_7 has completed. Resume your work using the result below.\nnope\nCommand exited with code 1\n</system-notice>","details":{"jobs":[{"jobId":"bg_7","type":"bash","durationMs":900}]}}]}"#,
            )
        };
        writeln!(
            stdout,
            "{{\"id\":{},\"type\":\"response\",\"command\":{},\"success\":true,\"data\":{}}}",
            json_string(id),
            json_string(command),
            data
        )
        .unwrap();
        stdout.flush().unwrap();
    }
}

fn codex(trace: std::ffi::OsString) {
    let mut trace = std::fs::OpenOptions::new().create(true).append(true).open(trace).unwrap();
    let name_file = std::env::var_os("FIXTURE_CODEX_NAME").unwrap();
    let mut stdout = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        let Some(id) = line.split_once("\"id\":").map(|(_, rest)| rest.split(',').next().unwrap()) else { continue };
        let result = if line.contains("\"method\":\"initialize\"") {
            writeln!(trace, "initialize").unwrap();
            "{}".to_owned()
        } else if line.contains("\"method\":\"thread/list\"") {
            writeln!(trace, "list").unwrap();
            let name = std::fs::read_to_string(&name_file).unwrap();
            if name == "exit" {
                std::fs::write(&name_file, "Recovered").unwrap();
                return;
            }
            if name == "hang" {
                continue;
            }
            if line.contains("\"cursor\":\"next\"") {
                format!(r#"{{"data":[{{"id":"older","cwd":"/test","name":{},"updatedAt":1}}]}}"#, json_string(&name))
            } else {
                let rows = (0..50)
                    .map(|i| format!(r#"{{"id":"session-{i}","cwd":"/test","name":{},"updatedAt":2}}"#, json_string(&name)))
                    .collect::<Vec<_>>()
                    .join(",");
                format!(r#"{{"data":[{rows}],"nextCursor":"next"}}"#)
            }
        } else {
            continue;
        };
        writeln!(stdout, r#"{{"id":{id},"result":{result}}}"#).unwrap();
        stdout.flush().unwrap();
    }
}
