//! The authentication inventory for every HTTP route the daemon registers.
//!
//! Axum's `Router` cannot be enumerated, so the test at the bottom scans the
//! registration sites in this crate's source (`.route(`, `.fallback(`, and
//! the nesting forms) and fails when a registered route has no row here, a
//! row names no registered route, or a row's class is missing its required
//! detail. Adding a route means deciding how it authenticates in the same
//! change; removing one means removing its row. Test-only routers (files
//! named `tests`/`*_tests`/`harness`, and `#[cfg(test)] mod` blocks) are
//! not served by the daemon and are excluded from the scan.

/// How one registered route authenticates. The detail fields are required:
/// the test rejects an empty scope, authorizes/expires pair, exchange
/// detail, or public reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // read by the inventory test; see ROUTES
pub(crate) enum Auth {
    /// A bearer credential carrying the named scope (a client scope such as
    /// `orchestration:read`, or a session-scoped capability where no client
    /// scope exists).
    Bearer { scope: &'static str },
    /// An unguessable ticket in the path is the only credential.
    Ticket { authorizes: &'static str, expires: &'static str },
    /// Pairing, session, or machine-join exchange: the credential presented
    /// is traded for a token, ticket, grant, or membership.
    Exchange { detail: &'static str },
    /// Served without a credential, for the stated reason.
    Public { reason: &'static str },
}

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)] // read by the inventory test; see ROUTES
pub(crate) struct RouteAuth {
    pub method: &'static str,
    pub path: &'static str,
    pub auth: Auth,
}

const fn bearer(method: &'static str, path: &'static str, scope: &'static str) -> RouteAuth {
    RouteAuth { method, path, auth: Auth::Bearer { scope } }
}
const fn ticket(method: &'static str, path: &'static str, authorizes: &'static str, expires: &'static str) -> RouteAuth {
    RouteAuth { method, path, auth: Auth::Ticket { authorizes, expires } }
}
const fn exchange(method: &'static str, path: &'static str, detail: &'static str) -> RouteAuth {
    RouteAuth { method, path, auth: Auth::Exchange { detail } }
}
const fn public(method: &'static str, path: &'static str, reason: &'static str) -> RouteAuth {
    RouteAuth { method, path, auth: Auth::Public { reason } }
}

/// CORS preflight for the bearer routes below: it carries no credential and
/// returns no data, and only an allow-listed origin is answered.
const PREFLIGHT: &str = "CORS preflight only; no credential, no data, allow-listed origins only";
const READ: &str = "orchestration:read";
const PREVIEW_EXPIRY: &str = "sliding 10 minutes of disuse, hard cap 2 hours from minting";

/// Every route registered on the daemon's listeners: `http::routes`,
/// `native_tools_mcp::routes`, `network::routes`, `/ws` in `lib.rs`, and
/// the login-handoff fallback on its own loopback listener.
// The inventory is documentation enforced by the test below; nothing at
// runtime reads it, so the compiler would otherwise call it dead.
#[allow(dead_code)]
pub(crate) const ROUTES: &[RouteAuth] = &[
    // http::routes
    bearer("GET", "/links/icon", READ),
    public("OPTIONS", "/links/icon", PREFLIGHT),
    public(
        "GET",
        "/health",
        "liveness only; the challenge answer is an HMAC proof keyed by the bootstrap token, which never leaves the daemon",
    ),
    ticket("GET", "/artifact-preview/{ticket}", "one artifact document, consumed on first use", "30 seconds from minting"),
    ticket("GET", "/visual-frame/{ticket}", "one visual frame document, consumed on first use", "30 seconds from minting"),
    ticket("GET", "/preview-files/{ticket}", "the index of one preview folder", PREVIEW_EXPIRY),
    ticket("GET", "/preview-files/{ticket}/", "the index of one preview folder", PREVIEW_EXPIRY),
    ticket("GET", "/preview-files/{ticket}/{*path}", "files under one preview folder", PREVIEW_EXPIRY),
    ticket("ANY", "/preview-proxy/{ticket}", "proxying to one local dev server port", PREVIEW_EXPIRY),
    ticket("ANY", "/preview-proxy/{ticket}/", "proxying to one local dev server port", PREVIEW_EXPIRY),
    ticket("ANY", "/preview-proxy/{ticket}/{*path}", "proxying to one local dev server port", PREVIEW_EXPIRY),
    ticket("GET", "/video/{ticket}", "the player page for one video file", PREVIEW_EXPIRY),
    ticket("GET", "/video/{ticket}/media", "byte ranges of one video file", PREVIEW_EXPIRY),
    ticket("GET", "/pdf/{ticket}", "the PDF.js viewer page for one PDF file", PREVIEW_EXPIRY),
    ticket("GET", "/pdf/{ticket}/", "the PDF.js viewer page for one PDF file", PREVIEW_EXPIRY),
    ticket("GET", "/pdf/{ticket}/media", "byte ranges of one PDF file", PREVIEW_EXPIRY),
    ticket("OPTIONS", "/pdf/{ticket}/media", "CORS preflight for byte ranges of one PDF file", PREVIEW_EXPIRY),
    ticket("GET", "/pdf/{ticket}/assets/{file}", "pinned PDF.js viewer scripts for one PDF ticket", PREVIEW_EXPIRY),
    ticket("OPTIONS", "/pdf/{ticket}/assets/{file}", "CORS preflight for pinned PDF.js viewer scripts", PREVIEW_EXPIRY),
    exchange("POST", "/pair", "a pairing code is redeemed for a device token, or held for host approval"),
    public("OPTIONS", "/pair", PREFLIGHT),
    exchange("POST", "/pair/claim", "the secret claim from POST /pair collects the pairing decision; the code itself is refused"),
    public("OPTIONS", "/pair/claim", PREFLIGHT),
    exchange(
        "POST",
        "/session",
        "any authenticated bearer credential is exchanged for a single-use WebSocket ticket that expires in 30 seconds",
    ),
    public("OPTIONS", "/session", PREFLIGHT),
    bearer("POST", "/assets", "orchestration:operate"),
    public("OPTIONS", "/assets", PREFLIGHT),
    bearer("GET", "/assets/{id}", READ),
    public("OPTIONS", "/assets/{id}", PREFLIGHT),
    bearer("GET", "/exports/{id}", READ),
    public("OPTIONS", "/exports/{id}", PREFLIGHT),
    bearer("GET", "/assets/{id}/thumb", READ),
    public("OPTIONS", "/assets/{id}/thumb", PREFLIGHT),
    bearer("GET", "/projects/{id}/icon", READ),
    public("OPTIONS", "/projects/{id}/icon", PREFLIGHT),
    bearer("GET", "/threads/{id}/file", READ),
    public("OPTIONS", "/threads/{id}/file", PREFLIGHT),
    bearer("GET", "/threads/{id}/image", READ),
    public("OPTIONS", "/threads/{id}/image", PREFLIGHT),
    bearer("GET", "/threads/{id}/diff-blob", READ),
    public("OPTIONS", "/threads/{id}/diff-blob", PREFLIGHT),
    bearer("GET", "/github/image", READ),
    public("OPTIONS", "/github/image", PREFLIGHT),
    bearer("POST", "/threads/{id}/snapshot", READ),
    public("OPTIONS", "/threads/{id}/snapshot", PREFLIGHT),
    bearer("GET", "/threads/{id}/visuals/{visual}/snapshot/{file}", READ),
    public("OPTIONS", "/threads/{id}/visuals/{visual}/snapshot/{file}", PREFLIGHT),
    // native_tools_mcp::routes: session-scoped capabilities, never a client token.
    // Loopback only, and the peer relay refuses to carry these paths to another machine.
    bearer("POST", "/native-tools/mcp", "session-scoped native-tool capability; revoked with the agent session"),
    bearer(
        "POST",
        "/native-tools/askpass",
        "session-scoped askpass capability, loopback only with no Origin; revoked with the agent session",
    ),
    bearer(
        "POST",
        "/native-tools/browser",
        "session-scoped open-url capability, loopback only with no Origin; revoked with the agent session",
    ),
    // network::routes
    public(
        "GET",
        "/.well-known/koko/machine",
        "unauthenticated machine identity; the answer is signed over the caller's nonce so a client can verify the route it reached",
    ),
    exchange(
        "POST",
        "/network/session",
        "a member machine's signed, replay-checked request is exchanged for a short-lived machine grant bound to its address",
    ),
    exchange(
        "POST",
        "/network/offer",
        "a join offer is accepted only with the six-digit code this machine shows, or a tailnet-verified click from the network owner",
    ),
    exchange("POST", "/network/merge", "a merge offer is accepted only from an untagged tailnet node of this network's owner"),
    bearer("GET", "/relay/{machine_id}/ws", READ),
    bearer("ANY", "/relay/{machine_id}/http/{*path}", READ),
    ticket(
        "ANY",
        "/relay/{machine_id}/page/{ticket}/{*path}",
        "one page subtree on one target machine, bound to the device token that minted it",
        PREVIEW_EXPIRY,
    ),
    // lib.rs
    bearer(
        "GET",
        "/ws",
        "any authenticated principal (each RPC method checks its own scopes), a single-use /session ticket, or a machine grant carrying its machine scopes",
    ),
    // login_handoff: a fallback on a loopback-only listener, at the path the
    // sign-in provider redirects to; the state check is the credential.
    exchange(
        "ANY",
        "<login-handoff path>",
        "loopback only; the redirect must match the expected path and state, one redirect is taken, and the listener stops at the sign-in's expiry",
    ),
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};

    type Route = (String, String); // (method, path)

    /// Problems with an inventory against a registered route set, each
    /// naming the route. Empty means the inventory is exact and complete.
    fn validate(inventory: &[RouteAuth], registered: &BTreeSet<Route>) -> Vec<String> {
        let mut problems = Vec::new();
        let mut rows: BTreeSet<Route> = BTreeSet::new();
        for row in inventory {
            let key = (row.method.to_string(), row.path.to_string());
            if !rows.insert(key.clone()) {
                problems.push(format!("duplicate inventory row for {} {}", row.method, row.path));
            }
            match row.auth {
                Auth::Bearer { scope } if scope.trim().is_empty() => {
                    problems.push(format!("{} {} is bearer-authenticated without a required scope", row.method, row.path));
                }
                Auth::Ticket { authorizes, expires } if authorizes.trim().is_empty() || expires.trim().is_empty() => {
                    problems.push(format!(
                        "{} {} is a ticket route without what the ticket authorizes and when it expires",
                        row.method, row.path
                    ));
                }
                Auth::Exchange { detail } if detail.trim().is_empty() => {
                    problems.push(format!("{} {} is an exchange route without its credential detail", row.method, row.path));
                }
                Auth::Public { reason } if reason.trim().is_empty() => {
                    problems.push(format!("{} {} is public without a stated reason", row.method, row.path));
                }
                _ => {}
            }
            // A ticket in the path is the credential; classifying it as
            // anything else (or a ticket class without one) is a mistake
            // the inventory exists to catch.
            let ticket_in_path = row.path.contains("{ticket}");
            if ticket_in_path != matches!(row.auth, Auth::Ticket { .. }) {
                problems.push(format!(
                    "{} {} carries a ticket in its path but is not classified as a ticket route, or the reverse",
                    row.method, row.path
                ));
            }
        }
        for (method, path) in registered.difference(&rows) {
            problems.push(format!(
                "registered route {method} {path} has no inventory row; classify how it authenticates in route_auth::ROUTES"
            ));
        }
        for (method, path) in rows.difference(registered) {
            problems.push(format!("inventory row {method} {path} names no registered route; remove it or restore the route"));
        }
        problems
    }

    #[test]
    fn every_registered_route_is_classified() {
        let registered = registered_routes();
        let problems = validate(ROUTES, &registered);
        assert!(problems.is_empty(), "HTTP route auth inventory is out of date:\n{}", problems.join("\n"));
    }

    #[test]
    fn an_unclassified_or_stale_route_is_named() {
        let registered: BTreeSet<Route> = [("GET".into(), "/new".into())].into();
        let problems = validate(&[public("GET", "/gone", "")], &registered);
        assert!(problems.iter().any(|p| p.contains("GET /new has no inventory row")), "{problems:?}");
        assert!(problems.iter().any(|p| p.contains("GET /gone names no registered route")), "{problems:?}");
        assert!(problems.iter().any(|p| p.contains("GET /gone is public without a stated reason")), "{problems:?}");
    }

    /// Scan this crate's source for route registrations. Axum cannot
    /// enumerate a built `Router`, so the registration sites are the
    /// checked source of truth; see the module docs for what is excluded.
    fn registered_routes() -> BTreeSet<Route> {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs(&src, &mut files);
        files.sort();

        // Path constants (`well_known::PATH`) resolve against the file whose
        // stem matches the qualifier: (stem, const name) -> value.
        let mut consts: BTreeMap<(String, String), String> = BTreeMap::new();
        let mut sources: Vec<(PathBuf, String)> = Vec::new();
        for file in &files {
            let text = std::fs::read_to_string(file).unwrap_or_else(|e| panic!("read {}: {e}", file.display()));
            let stem = file.file_stem().unwrap().to_string_lossy().into_owned();
            for (name, value) in string_consts(&text) {
                consts.insert((stem.clone(), name), value);
            }
            sources.push((file.clone(), text));
        }

        let mut registered = BTreeSet::new();
        for (file, text) in &sources {
            if is_test_file(file) || file.file_name().is_some_and(|n| n == "route_auth.rs") {
                continue;
            }
            let code = strip_test_modules(text);
            scan_registrations(file, &code, &consts, &mut registered);
        }
        registered
    }

    fn collect_rs(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap_or_else(|e| panic!("read {}: {e}", dir.display())) {
            let path = entry.expect("directory entry").path();
            if path.is_dir() {
                collect_rs(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    fn is_test_file(file: &Path) -> bool {
        let stem = file.file_stem().unwrap().to_string_lossy();
        stem == "tests" || stem.ends_with("_tests") || stem == "harness" || stem.starts_with("test_")
    }

    /// `const NAME: &str = "value";` declarations (any visibility).
    fn string_consts(text: &str) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for line in text.lines() {
            let line = line.trim();
            let Some(rest) = line.split("const ").nth(1) else { continue };
            let Some((name, rest)) = rest.split_once(':') else { continue };
            let Some(rest) = rest.trim().strip_prefix("&str") else { continue };
            let Some(rest) = rest.trim().strip_prefix('=') else { continue };
            let Some(value) = parse_string_literal(rest.trim()) else { continue };
            out.push((name.trim().to_string(), value));
        }
        out
    }

    fn parse_string_literal(text: &str) -> Option<String> {
        let text = text.strip_prefix('"')?;
        let mut value = String::new();
        let mut chars = text.chars();
        loop {
            match chars.next()? {
                '"' => return Some(value),
                '\\' => value.push(chars.next()?),
                c => value.push(c),
            }
        }
    }

    /// Remove `#[cfg(test)] mod ... { ... }` blocks, brace-balanced and
    /// string/comment aware enough for this crate's source.
    fn strip_test_modules(text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(at) = rest.find("#[cfg(test)]") {
            let after = &rest[at + "#[cfg(test)]".len()..];
            let trimmed = after.trim_start();
            // Only an inline module is stripped; `mod tests;` names a file
            // the scan already skips, and other cfg(test) items stay (a
            // route registered in one would demand an inventory row, which
            // fails safe).
            let head_end = trimmed.find([';', '{']).unwrap_or(trimmed.len());
            let head = &trimmed[..head_end];
            let is_inline_mod = trimmed[head_end..].starts_with('{')
                && (head.starts_with("mod ") || head.starts_with("pub mod ") || head.starts_with("pub(crate) mod "));
            if !is_inline_mod {
                out.push_str(&rest[..at + "#[cfg(test)]".len()]);
                rest = after;
                continue;
            }
            out.push_str(&rest[..at]);
            let open = after.find('{').expect("inline mod has a body");
            rest = &after[skip_block(&after[open..]) + open..];
        }
        out.push_str(rest);
        out
    }

    /// Byte length of the `{...}` block starting at `text[0]`.
    fn skip_block(text: &str) -> usize {
        let bytes = text.as_bytes();
        let mut depth = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'"' => {
                    i += 1;
                    while i < bytes.len() && bytes[i] != b'"' {
                        if bytes[i] == b'\\' {
                            i += 1;
                        }
                        i += 1;
                    }
                }
                // A char literal such as '}' must not move the depth; a
                // lifetime ('a,) has no closing quote two bytes on.
                b'\'' if bytes.get(i + 2) == Some(&b'\'') => i += 2,
                b'\'' if bytes.get(i + 1) == Some(&b'\\') && bytes.get(i + 3) == Some(&b'\'') => i += 3,
                b'/' if bytes.get(i + 1) == Some(&b'/') => {
                    while i < bytes.len() && bytes[i] != b'\n' {
                        i += 1;
                    }
                    continue;
                }
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return i + 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        text.len()
    }

    fn scan_registrations(file: &Path, code: &str, consts: &BTreeMap<(String, String), String>, registered: &mut BTreeSet<Route>) {
        // Registration forms the scan cannot classify must fail loudly
        // rather than slip a route past the inventory.
        for form in [".nest(", ".nest_service(", ".route_service("] {
            assert!(
                !code.contains(form),
                "{} uses {form}, which the route auth inventory scan cannot classify; extend route_auth's scan",
                file.display()
            );
        }
        let mut rest = code;
        while let Some(at) = rest.find(".fallback(") {
            let handler = rest[at + ".fallback(".len()..].trim_start();
            assert!(
                file.file_name().is_some_and(|n| n == "login_handoff.rs") && handler.starts_with("catch_redirect"),
                "{} registers a fallback the route auth inventory does not know; classify it in route_auth::ROUTES and extend the scan",
                file.display()
            );
            registered.insert(("ANY".into(), "<login-handoff path>".into()));
            rest = &rest[at + ".fallback(".len()..];
        }
        let mut rest = code;
        while let Some(at) = rest.find(".route(") {
            let args = rest[at + ".route(".len()..].trim_start();
            // The registration statement runs to the next `.route(` or the
            // end of the chain; methods are read from that span only.
            let span_end = [args.find(".route("), args.find(".layer("), args.find(".with_state("), args.find(';'), args.find("\n}")]
                .into_iter()
                .flatten()
                .min()
                .unwrap_or(args.len());
            let span = &args[..span_end];
            let path = route_path(file, args, consts);
            let methods = route_methods(span);
            assert!(
                !methods.is_empty(),
                "{} registers {path} with no method the scan recognizes; extend route_auth's scan",
                file.display()
            );
            for method in methods {
                registered.insert((method, path.clone()));
            }
            rest = &rest[at + ".route(".len()..];
        }
    }

    fn route_path(file: &Path, args: &str, consts: &BTreeMap<(String, String), String>) -> String {
        if let Some(path) = parse_string_literal(args) {
            return path;
        }
        // A path constant such as `well_known::PATH`.
        let ident: String = args.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':').collect();
        let mut parts = ident.rsplit("::");
        let name = parts.next().unwrap_or_default();
        let stem = parts.next().unwrap_or_default();
        consts
            .get(&(stem.to_string(), name.to_string()))
            .cloned()
            .unwrap_or_else(|| panic!("{} registers a route with path `{ident}`, which the scan cannot resolve; use a string literal or a &str const in the named module", file.display()))
    }

    fn route_methods(span: &str) -> Vec<String> {
        let mut methods = Vec::new();
        for (needle, method) in [
            ("get(", "GET"),
            ("post(", "POST"),
            ("put(", "PUT"),
            ("delete(", "DELETE"),
            ("patch(", "PATCH"),
            ("head(", "HEAD"),
            ("options(", "OPTIONS"),
            ("any(", "ANY"),
        ] {
            // Word-boundary match, so handlers like `get_asset(` do not
            // read as the `get(` routing function.
            let mut rest = span;
            while let Some(at) = rest.find(needle) {
                let before = rest[..at].chars().next_back();
                if before.is_none_or(|c| !(c.is_alphanumeric() || c == '_')) {
                    methods.push(method.to_string());
                    break;
                }
                rest = &rest[at + needle.len()..];
            }
        }
        methods
    }
}
