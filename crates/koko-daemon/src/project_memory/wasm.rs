//! The memory rules, run as WebAssembly.
//!
//! They are written in Blood and come from an MIT-licensed project, with changes; the credit is in
//! `THIRD_PARTY_NOTICES.md`. The parts that decide what is worth remembering, what replaces what,
//! and what a search answers with need no host access, so they compile to one module
//! (`blood/project-memory/project-memory.wasm`, source beside it) that imports nothing: it cannot
//! open a file, read a clock or reach the network. Koko passes JSON in and reads JSON back; storage
//! stays in [`super::store`].
//!
//! Every call gets a fresh instance with bounded memory and work, so nothing carries over from one
//! project to another and a trap costs only that call.

use std::sync::OnceLock;

use anyhow::{Context, Result, anyhow, bail};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use wasmi::{Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder};

static WASM: &[u8] = include_bytes!("../../blood/project-memory/project-memory.wasm");

/// The largest reply a call may write. The longest is a turn's redacted lines.
const REPLY_MAX: usize = 1024 * 1024;
/// The largest request passed in.
const REQUEST_MAX: usize = 4 * 1024 * 1024;
const MEMORY_MAX: usize = 48 * 1024 * 1024;
/// Work allowed per call. The heaviest real call, distilling a full window of lines, uses under a tenth of it.
const FUEL: u64 = 6_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum Operation {
    Observe = 1,
    Distill = 2,
    Settle = 3,
    Expression = 4,
    Search = 5,
    Pack = 6,
    Read = 7,
    Redact = 8,
}

/// A step the daemon saw, before anything is redacted or cut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct Step {
    /// `prompt`, `answer`, `command`, `file-change` or `tool`.
    pub kind: &'static str,
    pub text: String,
    pub output: String,
    pub failed: bool,
}

/// What is kept of a step: redacted, cut, and with a failed command named as one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Line {
    pub kind: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Draft {
    pub kind: String,
    pub title: String,
    pub body: String,
}

/// A stored memory as the rules read it. `superseded_by` is 0 for a current one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct Stored {
    pub id: i64,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub automatic: bool,
    pub at: i64,
    pub uses: u64,
    pub superseded_by: i64,
}

/// What a new memory does to the current ones.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(super) struct Settled {
    pub restates: bool,
    pub replaced: Vec<i64>,
    pub related: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(super) struct Found {
    pub text: String,
    pub ids: Vec<i64>,
}

#[derive(Serialize, Deserialize)]
struct Text {
    text: String,
}

/// The module, compiled on first use and kept: a few milliseconds and about a megabyte.
struct Compiled {
    engine: Engine,
    module: Module,
}

fn compiled() -> Result<&'static Compiled> {
    static COMPILED: OnceLock<std::result::Result<Compiled, String>> = OnceLock::new();
    COMPILED
        .get_or_init(|| {
            let mut config = Config::default();
            config.consume_fuel(true);
            let engine = Engine::new(&config);
            let module = Module::new(&engine, WASM).map_err(|error| error.to_string())?;
            Ok(Compiled { engine, module })
        })
        .as_ref()
        .map_err(|error| anyhow!("the memory rules could not be loaded: {error}"))
}

fn call<Q: Serialize, R: DeserializeOwned>(operation: Operation, request: &Q) -> Result<R> {
    let request = serde_json::to_vec(request)?;
    if request.len() > REQUEST_MAX {
        bail!("too much to remember at once ({} bytes)", request.len());
    }
    let reply = run(operation, &request).with_context(|| format!("the memory rules failed ({operation:?})"))?;
    Ok(serde_json::from_slice(&reply)?)
}

fn run(operation: Operation, request: &[u8]) -> Result<Vec<u8>> {
    let Compiled { engine, module } = compiled()?;
    let limits: StoreLimits = StoreLimitsBuilder::new().memory_size(MEMORY_MAX).instances(1).memories(1).build();
    let mut store = Store::new(engine, limits);
    store.limiter(|limits| limits);
    store.set_fuel(FUEL)?;
    let instance = Linker::new(engine).instantiate_and_start(&mut store, module)?;
    instance.get_typed_func::<(), ()>(&store, "__wasm_call_ctors")?.call(&mut store, ())?;
    let memory = instance.get_memory(&store, "memory").ok_or_else(|| anyhow!("no memory"))?;

    let request_len = u32::try_from(request.len())?;
    let reply_max = u32::try_from(REPLY_MAX)?;
    // One buffer for both, the request first. The instance is dropped after the call, so it is never freed.
    let buffer = instance.get_typed_func::<(u32, u32), u32>(&store, "blood_alloc")?.call(&mut store, (request_len + reply_max, 16))?;
    if buffer == 0 {
        bail!("out of memory");
    }
    memory.write(&mut store, buffer as usize, request)?;
    let written = instance
        .get_typed_func::<(u32, u32, u32, u32, u32), i64>(&store, "koko_memory_rules")?
        .call(&mut store, (operation as u32, buffer, request_len, buffer + request_len, reply_max))?;
    let written = usize::try_from(written).map_err(|_| anyhow!("refused the request ({written})"))?;
    if written > REPLY_MAX {
        bail!("wrote past its buffer");
    }
    let mut reply = vec![0; written];
    memory.read(&store, buffer as usize + request.len(), &mut reply)?;
    Ok(reply)
}

/// Redact and cut a turn's steps into the lines that are kept.
pub(super) fn observe(steps: &[Step]) -> Result<Vec<Line>> {
    #[derive(Serialize)]
    struct Request<'a> {
        steps: &'a [Step],
    }
    #[derive(Deserialize)]
    struct Reply {
        lines: Vec<Line>,
    }
    call::<_, Reply>(Operation::Observe, &Request { steps }).map(|reply| reply.lines)
}

/// What a chat's lines are worth remembering as. `root` is the folder file paths are shown from.
pub(super) fn distill(root: &str, lines: &[Line]) -> Result<Vec<Draft>> {
    #[derive(Serialize)]
    struct Request<'a> {
        root: &'a str,
        lines: &'a [Line],
    }
    #[derive(Deserialize)]
    struct Reply {
        drafts: Vec<Draft>,
    }
    call::<_, Reply>(Operation::Distill, &Request { root, lines }).map(|reply| reply.drafts)
}

pub(super) fn settle(draft: &Draft, current: &[Stored]) -> Result<Settled> {
    #[derive(Serialize)]
    struct Request<'a> {
        draft: &'a Draft,
        current: &'a [Stored],
    }
    call(Operation::Settle, &Request { draft, current })
}

/// The FTS5 expression that finds candidates for a question; empty when it holds no word worth searching.
pub(super) fn expression(query: &str) -> Result<String> {
    call::<_, Text>(Operation::Expression, &Text { text: query.into() }).map(|reply| reply.text)
}

/// Rank candidates for a question and write the answer an agent reads.
pub(super) fn search(query: &str, limit: usize, found: &[Stored], replaced: &[Stored]) -> Result<Found> {
    #[derive(Serialize)]
    struct Request<'a> {
        query: &'a str,
        limit: usize,
        found: &'a [Stored],
        replaced: &'a [Stored],
    }
    call(Operation::Search, &Request { query, limit, found, replaced })
}

/// The short index a new session starts with; empty when there is nothing to say.
pub(super) fn pack(budget_in_bytes: usize, rules: &[Stored], work: &[Stored], most_used: &[Stored]) -> Result<String> {
    #[derive(Serialize)]
    struct Request<'a> {
        budget_in_bytes: usize,
        rules: &'a [Stored],
        work: &'a [Stored],
        most_used: &'a [Stored],
    }
    call::<_, Text>(Operation::Pack, &Request { budget_in_bytes, rules, work, most_used }).map(|reply| reply.text)
}

/// One memory in full, then the versions it replaced.
pub(super) fn read(memory: &Stored, older: &[Stored]) -> Result<String> {
    #[derive(Serialize)]
    struct Request<'a> {
        memory: &'a Stored,
        older: &'a [Stored],
    }
    call::<_, Text>(Operation::Read, &Request { memory, older }).map(|reply| reply.text)
}

/// Hide what looks like a credential.
pub(super) fn redact(text: &str) -> Result<String> {
    call::<_, Text>(Operation::Redact, &Text { text: text.into() }).map(|reply| reply.text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_module_imports_nothing() {
        let imports: Vec<_> = compiled().unwrap().module.imports().map(|import| import.name().to_owned()).collect();
        assert!(imports.is_empty(), "the rules must have no way out to the machine: {imports:?}");
    }

    #[test]
    fn a_request_it_cannot_read_is_an_error_and_the_next_call_works() {
        assert!(run(Operation::Distill, b"not json").is_err());
        assert!(run(Operation::Distill, &[0xff, 0xfe]).is_err());
        assert_eq!(expression("which Redis cache").unwrap(), r#""redis"* OR "cach"*"#);
    }

    #[test]
    fn a_secret_is_hidden_before_a_line_is_kept() {
        let step = Step {
            kind: "command",
            text: format!("API_TOKEN={} ./deploy.sh", "abcd1234efgh5678"),
            output: "Error: password=hunter2hunter2 refused".into(),
            failed: true,
        };
        let line = observe(&[step]).unwrap().remove(0);
        assert_eq!(line.kind, "failed-command");
        assert!(!line.body.contains("abcd1234") && !line.body.contains("hunter2"), "{}", line.body);
    }
}
