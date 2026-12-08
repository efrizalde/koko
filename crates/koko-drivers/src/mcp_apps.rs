//! MCP Apps (SEP-1865, `io.modelcontextprotocol/ui`): what Claude Code and Codex report about app tools,
//! read the way T3 Code reads it (`packages/shared/src/mcpApp.ts`, `ClaudeAdapterV2.ts`, `CodexAdapterV2.ts`).
use serde_json::{Value, json};

pub const MCP_APP_MIME_TYPE: &str = "text/html;profile=mcp-app";
pub const MCP_APP_EXTENSION_ID: &str = "io.modelcontextprotocol/ui";
pub const MCP_APP_RESOURCE_SCHEME: &str = "ui://";
const MAX_RESOURCE_URI_LENGTH: usize = 4096;
/// Without these a Claude tool carries no `_meta.ui` and an app's call would reach the model.
pub(crate) const CLAUDE_MCP_APP_CAPABILITIES: [&str; 3] =
    ["mcp_tool_ui_meta_v1", "mcp_read_resource_v1", "mcp_call_result_not_for_model_v1"];
pub(crate) const NO_MCP_APPS: &str = "This harness can't run MCP apps.";
/// The notice Claude Code and Codex drivers emit once a compaction finished: the conversation now starts from a summary.
pub const CONTEXT_COMPACTED: &str = "Context compacted";

/// Claude Code's `system/init` lists every capability MCP Apps need.
pub(crate) fn claude_supports_mcp_apps(init: &Value) -> bool {
    let Some(capabilities) = init.get("capabilities").and_then(Value::as_array) else { return false };
    CLAUDE_MCP_APP_CAPABILITIES.iter().all(|needed| capabilities.iter().any(|c| c.as_str() == Some(needed)))
}

/// A tool's `_meta.ui.resourceUri`, or the deprecated flat `ui/resourceUri`.
pub fn tool_resource_uri(meta: &Value) -> Option<String> {
    let uri = meta.pointer("/ui/resourceUri").or_else(|| meta.get("ui/resourceUri"))?.as_str()?;
    (uri.len() <= MAX_RESOURCE_URI_LENGTH && uri.starts_with(MCP_APP_RESOURCE_SCHEME)).then(|| uri.to_owned())
}

/// The spec's default: a tool without `visibility` is visible to both the model and the app.
pub fn tool_callable_by_app(meta: &Value) -> bool {
    match meta.pointer("/ui/visibility") {
        Some(Value::Array(visibility)) => visibility.iter().any(|entry| entry.as_str() == Some("app")),
        _ => true,
    }
}

fn claude_name_part(name: &str) -> String {
    name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// Claude Code's `mcp__<server>__` prefix; it also collapses and trims `_` in `claude.ai ` connector names.
pub(crate) fn claude_tool_prefix(server: &str) -> String {
    let part = claude_name_part(server);
    let part = if server.starts_with("claude.ai ") {
        let mut collapsed = String::with_capacity(part.len());
        for c in part.chars() {
            if !(c == '_' && collapsed.ends_with('_')) {
                collapsed.push(c);
            }
        }
        collapsed.trim_matches('_').to_owned()
    } else {
        part
    };
    format!("mcp__{part}__")
}

pub(crate) fn claude_tool_name(server: &str, tool: &str) -> String {
    format!("{}{}", claude_tool_prefix(server), claude_name_part(tool))
}

/// Claude routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so overlapping prefixes are ambiguous.
fn claude_prefix_overlaps(servers: &[Value], server: &str) -> bool {
    let prefix = claude_tool_prefix(server);
    servers.iter().filter_map(|status| status.get("name").and_then(Value::as_str)).any(|other| {
        other != server && {
            let other = claude_tool_prefix(other);
            other.starts_with(&prefix) || prefix.starts_with(&other)
        }
    })
}

/// The connected server and tool behind Claude's `mcp__server__tool` name in an `mcp_status` reply (`mcpServers`).
/// An ambiguous name matches nothing, so a plain tool row is shown.
pub(crate) fn find_claude_tool(servers: &[Value], tool_name: &str) -> Option<(String, Value)> {
    let mut matches =
        servers.iter().filter(|status| status.get("status").and_then(Value::as_str) == Some("connected")).flat_map(|status| {
            let server = status.get("name").and_then(Value::as_str).unwrap_or_default();
            let prefix = claude_tool_prefix(server);
            let tools = status.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
            tools
                .into_iter()
                .filter(move |tool| {
                    tool_name.starts_with(&prefix)
                        && tool
                            .get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|name| format!("{prefix}{}", claude_name_part(name)) == tool_name)
                })
                .map(move |tool| (server.to_owned(), tool))
        });
    let first = matches.next()?;
    (matches.next().is_none() && !claude_prefix_overlaps(servers, &first.0)).then_some(first)
}

/// The app tool a Claude `mcp__…` call opened: `(server, tool, resource uri)`.
pub(crate) fn claude_app_tool(servers: &[Value], tool_name: &str) -> Option<(String, String, String)> {
    let (server, tool) = find_claude_tool(servers, tool_name)?;
    let uri = tool_resource_uri(tool.get("_meta")?)?;
    Some((server, tool.get("name")?.as_str()?.to_owned(), uri))
}

/// Claude's live permission rules (`list_permission_rules` → `state.rules`), or `None` when they can't be read in full: a
/// settings file Claude couldn't parse was skipped, so its rules are missing from the list.
pub(crate) fn claude_permission_rules(reply: &Value) -> Option<Vec<Value>> {
    let state = reply.get("state")?;
    if state.get("errors").and_then(Value::as_array).is_some_and(|errors| !errors.is_empty()) {
        return None;
    }
    state.get("rules")?.as_array().cloned()
}

/// Deliberately broader than Claude's matcher (T3 Code's `claudeRulesMayCoverMcpTools`): Claude also matches rules
/// against server aliases Koko can't list, and an alias may contain `__`, so any `mcp__` rule or wildcard may cover
/// any MCP tool. A false match only refuses an app's call, or asks first.
pub(crate) fn claude_rules_may_cover_mcp_tools(rules: &[Value], behaviors: &[&str]) -> bool {
    rules.iter().any(|entry| {
        let rule = entry.get("rule").and_then(Value::as_str).unwrap_or_default();
        let name = rule.split('(').next().unwrap_or(rule);
        entry.get("behavior").and_then(Value::as_str).is_some_and(|behavior| behaviors.contains(&behavior))
            && entry.get("notInEffect").and_then(Value::as_bool) != Some(true)
            && (name.starts_with("mcp__") || name.contains('*'))
    })
}

/// Claude reports `annotations` as `readOnly`/`destructive`/`openWorld`; apps expect MCP's `*Hint` names.
/// Claude lists no input schema, and apps require one in `hostContext.toolInfo.tool`.
/// An app's calls skip Claude's permission check, so `readOnlyHint`, which skips Koko's prompt, needs readable `rules`
/// with no ask or deny rule that may cover the tool (T3 Code's `claudeMcpToolForApps`).
pub(crate) fn claude_tool_for_apps(tool: &Value, rules: Option<&[Value]>) -> Value {
    let annotations = tool.get("annotations").cloned().unwrap_or_else(|| json!({}));
    let mut hints = serde_json::Map::new();
    for (from, to) in [("readOnly", "readOnlyHint"), ("destructive", "destructiveHint"), ("openWorld", "openWorldHint")] {
        if let Some(value) = annotations.get(from).filter(|value| value.is_boolean()) {
            hints.insert(to.into(), value.clone());
        }
    }
    let read_only_unchecked = rules.is_none_or(|rules| claude_rules_may_cover_mcp_tools(rules, &["ask", "deny"]));
    if annotations.get("readOnly").and_then(Value::as_bool) == Some(true) && read_only_unchecked {
        hints.remove("readOnlyHint");
    }
    let mut out =
        json!({ "name": tool.get("name").cloned().unwrap_or(Value::Null), "inputSchema": { "type": "object" }, "annotations": hints });
    for key in ["description", "_meta"] {
        if let Some(value) = tool.get(key) {
            out[key] = value.clone();
        }
    }
    out
}

/// A model-turn MCP result flattens text `content` to a string; an app gets MCP's raw `CallToolResult`.
pub(crate) fn call_tool_result(value: &Value) -> Value {
    let record = value.as_object();
    let content = record.map_or(value, |record| record.get("content").unwrap_or(&Value::Null));
    let content = match content {
        Value::String(text) => json!([{ "type": "text", "text": text }]),
        Value::Array(blocks) => Value::Array(blocks.clone()),
        _ => json!([]),
    };
    let mut out = json!({ "content": content });
    if let Some(record) = record {
        if let Some(structured) = record.get("structuredContent").filter(|value| !value.is_null()) {
            out["structuredContent"] = structured.clone();
        }
        if record.get("isError").and_then(Value::as_bool) == Some(true) {
            out["isError"] = true.into();
        }
        if let Some(meta) = record.get("_meta").filter(|value| value.is_object()) {
            out["_meta"] = meta.clone();
        }
    }
    out
}

/// Codex reports an app on the `mcpToolCall` item: `mcpAppUi`, or the older `mcpAppResourceUri` and `appContext`.
pub(crate) fn codex_resource_uri(item: &Value) -> Option<String> {
    let uri = item
        .pointer("/mcpAppUi/resourceUri")
        .and_then(Value::as_str)
        .or_else(|| item.get("mcpAppResourceUri").and_then(Value::as_str))
        .or_else(|| item.pointer("/appContext/resourceUri").and_then(Value::as_str))?;
    (uri.len() <= MAX_RESOURCE_URI_LENGTH && uri.starts_with(MCP_APP_RESOURCE_SCHEME)).then(|| uri.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status() -> Vec<Value> {
        // Claude Code 2.1.332's `mcp_status` reply, trimmed.
        serde_json::from_value(json!([{"name":"counter","status":"connected","tools":[
            {"name":"show_counter","annotations":{"readOnly":true},"_meta":{"ui":{"resourceUri":"ui://counter/app"}}},
            {"name":"increment","annotations":{},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"model_only","annotations":{"readOnly":true},"_meta":{"ui":{"visibility":["model"]}}}
        ]},{"name":"pending","status":"pending","tools":[{"name":"show","_meta":{"ui":{"resourceUri":"ui://pending/app"}}}]}]))
        .unwrap()
    }

    #[test]
    fn claude_app_tools_come_from_mcp_status_ui_meta() {
        let servers = status();
        assert_eq!(
            claude_app_tool(&servers, "mcp__counter__show_counter"),
            Some(("counter".into(), "show_counter".into(), "ui://counter/app".into()))
        );
        assert_eq!(claude_app_tool(&servers, "mcp__counter__increment"), None, "a tool without a resource is a plain row");
        assert_eq!(claude_app_tool(&servers, "mcp__pending__show"), None, "only connected servers");
        assert_eq!(claude_app_tool(&servers, "Bash"), None);
        let init = json!({"capabilities":["mcp_tool_ui_meta_v1","mcp_read_resource_v1","mcp_call_result_not_for_model_v1","mcp_call_check_permissions_v1"]});
        assert!(claude_supports_mcp_apps(&init));
        assert!(!claude_supports_mcp_apps(&json!({"capabilities":["mcp_tool_ui_meta_v1"]})), "an older Claude shows plain tool rows");
        assert!(!claude_supports_mcp_apps(&json!({})));
    }

    #[test]
    fn claude_names_that_overlap_another_server_match_nothing() {
        let servers: Vec<Value> = serde_json::from_value(json!([
            {"name":"a","status":"connected","tools":[{"name":"b__show","_meta":{"ui":{"resourceUri":"ui://a/x"}}}]},
            {"name":"a__b","status":"connected","tools":[{"name":"show","_meta":{"ui":{"resourceUri":"ui://ab/x"}}}]}
        ]))
        .unwrap();
        assert_eq!(claude_app_tool(&servers, "mcp__a__b__show"), None);
        assert_eq!(claude_tool_name("claude.ai My  Server", "do.it"), "mcp__claude_ai_My_Server__do_it");
    }

    #[test]
    fn a_claude_ask_or_deny_rule_that_may_cover_the_tool_makes_the_app_ask() {
        let read_only = &status()[0]["tools"][0];
        let rules = |rules: Value| claude_permission_rules(&json!({"state":{"rules":rules}})).unwrap();
        let allow = rules(
            json!([{"behavior":"allow","rule":"mcp__counter__show_counter","source":"userSettings"},{"behavior":"ask","rule":"Bash(npm run *)"}]),
        );
        assert_eq!(claude_tool_for_apps(read_only, Some(&allow))["annotations"], json!({"readOnlyHint": true}));
        for covering in [
            json!([{"behavior":"ask","rule":"mcp__counter__show_counter"}]),
            json!([{"behavior":"ask","rule":"mcp__other"}]),
            json!([{"behavior":"deny","rule":"*"}]),
        ] {
            assert_eq!(claude_tool_for_apps(read_only, Some(&rules(covering.clone())))["annotations"], json!({}), "{covering}");
        }
        let idle = rules(json!([{"behavior":"ask","rule":"mcp__counter__show_counter","notInEffect":true}]));
        assert_eq!(claude_tool_for_apps(read_only, Some(&idle))["annotations"], json!({"readOnlyHint": true}));
        assert_eq!(claude_tool_for_apps(read_only, None)["annotations"], json!({}), "unreadable rules ask");
        assert!(claude_permission_rules(&json!({"state":{"rules":[],"errors":["bad settings.json"]}})).is_none());
        assert!(claude_rules_may_cover_mcp_tools(&rules(json!([{"behavior":"deny","rule":"mcp__x__y"}])), &["deny"]));
        assert!(!claude_rules_may_cover_mcp_tools(&rules(json!([{"behavior":"ask","rule":"mcp__x__y"}])), &["deny"]));
    }

    #[test]
    fn claude_tools_and_results_reach_apps_in_mcp_shape() {
        let tool = claude_tool_for_apps(&status()[0]["tools"][0], Some(&[]));
        assert_eq!(tool["annotations"], json!({"readOnlyHint": true}));
        assert_eq!(tool["inputSchema"], json!({"type":"object"}));
        assert_eq!(tool["_meta"]["ui"]["resourceUri"], "ui://counter/app");
        assert_eq!(call_tool_result(&json!("plain")), json!({"content":[{"type":"text","text":"plain"}]}));
        assert_eq!(
            call_tool_result(&json!({"content":[{"type":"text","text":"x"}],"structuredContent":{"count":2},"_meta":null})),
            json!({"content":[{"type":"text","text":"x"}],"structuredContent":{"count":2}})
        );
    }

    #[test]
    fn visibility_defaults_to_the_app_and_model() {
        assert!(tool_callable_by_app(&json!({})));
        assert!(tool_callable_by_app(&json!({"ui":{"visibility":["model","app"]}})));
        assert!(!tool_callable_by_app(&json!({"ui":{"visibility":["model"]}})));
        assert!(!tool_callable_by_app(&json!({"ui":{"visibility":[]}})));
    }

    #[test]
    fn codex_items_name_their_app_in_any_of_three_fields() {
        assert_eq!(
            codex_resource_uri(&json!({"mcpAppUi":{"resourceUri":"ui://a/b","preferredModelDisplayMode":"inline"}})).as_deref(),
            Some("ui://a/b")
        );
        assert_eq!(codex_resource_uri(&json!({"mcpAppResourceUri":"ui://legacy"})).as_deref(), Some("ui://legacy"));
        assert_eq!(codex_resource_uri(&json!({"appContext":{"resourceUri":"ui://older"}})).as_deref(), Some("ui://older"));
        assert_eq!(codex_resource_uri(&json!({"mcpAppUi":{"resourceUri":"https://not-an-app"}})), None);
        assert_eq!(codex_resource_uri(&json!({"mcpAppUi":null})), None);
        assert_eq!(tool_resource_uri(&json!({"ui/resourceUri":"ui://flat"})).as_deref(), Some("ui://flat"));
    }
}
