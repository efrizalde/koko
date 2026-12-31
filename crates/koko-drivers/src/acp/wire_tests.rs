use super::*;

fn negotiated(answer: Value) -> Wire {
    let wire = Wire::default();
    let sent = wire.outgoing(json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": 1, "clientCapabilities": {}, "clientInfo": { "name": "koko", "version": "1" } } }));
    let params = &sent.to_agent[0]["params"];
    assert_eq!(params["protocolVersion"], 2, "V2 is offered");
    assert_eq!(params["info"]["name"], "koko", "in V2's shape");
    assert_eq!(params["clientInfo"]["name"], "koko", "and V1's");
    assert_eq!(params["clientCapabilities"], json!({}));
    wire.incoming(json!({ "jsonrpc": "2.0", "id": 0, "result": answer }));
    wire
}

fn v2() -> Wire {
    let wire = negotiated(json!({ "protocolVersion": 2, "info": { "name": "echo", "version": "1" }, "capabilities": {} }));
    let new = wire.outgoing(json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "/w", "mcpServers": [] } }));
    assert!(new.to_client.is_empty());
    wire.incoming(json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s", "configOptions": [
        { "configId": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "ask",
          "options": [{ "value": "ask", "name": "Ask" }, { "value": "yolo", "name": "Yolo" }] }] } }));
    wire
}

fn update(update: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s", "update": update } })
}

#[test]
fn an_answer_in_v1_shape_is_v1_whatever_number_it_reports() {
    // Antigravity answers `protocolVersion: 2` with V1's `agentInfo` and `agentCapabilities`.
    let wire = negotiated(json!({ "protocolVersion": 2, "agentInfo": { "name": "agy", "version": "1" }, "agentCapabilities": {} }));
    assert_eq!(wire.generation(), Some(Generation::V1));
    assert!(wire.passes_through());
    let load = json!({ "jsonrpc": "2.0", "id": 1, "method": "session/load", "params": { "sessionId": "s" } });
    assert_eq!(wire.outgoing(load.clone()).to_agent, [load]);
}

#[test]
fn a_v2_answer_reads_as_v1_and_its_session_setup_is_translated() {
    let wire = negotiated(json!({ "protocolVersion": 2, "info": { "name": "echo", "title": "Echo", "version": "1" },
        "capabilities": { "session": { "prompt": { "image": {} }, "mcp": { "http": {} } } },
        "authMethods": [{ "type": "agent", "methodId": "login", "name": "Sign in" }] }));
    assert_eq!(wire.generation(), Some(Generation::V2));
    let resume = wire.outgoing(json!({ "jsonrpc": "2.0", "id": 1, "method": "session/load", "params": {
        "sessionId": "s", "cwd": "/w", "mcpServers": [{ "name": "k", "command": "/bin/k", "args": [], "env": [] }] } }));
    let sent = &resume.to_agent[0];
    assert_eq!(sent["method"], "session/resume");
    assert_eq!(sent["params"]["replayFrom"], json!({ "type": "start" }));
    assert_eq!(sent["params"]["mcpServers"][0]["type"], "stdio");
    let login = wire.outgoing(json!({ "jsonrpc": "2.0", "id": 2, "method": "authenticate", "params": { "methodId": "login" } }));
    assert_eq!(login.to_agent[0]["method"], "auth/login");

    let caps =
        crate::acp_agent::probe::capabilities(&json!({ "protocolVersion": 2, "info": { "name": "echo", "title": "Echo", "version": "1" },
        "capabilities": { "session": { "prompt": { "image": {} }, "mcp": { "http": {} } } },
        "authMethods": [{ "type": "agent", "methodId": "login", "name": "Sign in" }] }));
    assert_eq!(
        (caps.protocol_version, caps.agent_name.as_deref(), caps.load_session, caps.images, caps.mcp_http),
        (2, Some("Echo"), true, true, true)
    );
    assert_eq!(caps.auth_methods[0].id, "login");
}

#[test]
fn mcp_transports_read_the_initialize_answer_as_sent() {
    use McpSupport::{Supported, Unknown, Unsupported};
    let v1 = |caps: Value| negotiated(json!({ "protocolVersion": 1, "agentCapabilities": caps })).mcp_transports();
    assert_eq!(v1(json!({ "mcpCapabilities": { "http": true } })), McpTransports { http: Supported, sse: Unsupported, stdio: Supported });
    assert_eq!(
        v1(json!({ "mcpCapabilities": { "http": false, "sse": true } })),
        McpTransports { http: Unsupported, sse: Supported, stdio: Supported }
    );
    assert_eq!(
        v1(json!({ "mcpCapabilities": {} })),
        McpTransports { http: Unsupported, sse: Unsupported, stdio: Supported },
        "reported, HTTP not among them"
    );
    assert_eq!(v1(json!({})), McpTransports { http: Unknown, sse: Unknown, stdio: Unknown }, "no MCP field is not a refusal");
    assert_eq!(v1(json!({ "mcpCapabilities": { "http": {} } })).http, Supported, "an object-valued flag still says yes");

    let v2 = |mcp: Value| {
        negotiated(json!({ "protocolVersion": 2, "info": { "name": "echo" }, "capabilities": { "session": { "mcp": mcp } } }))
            .mcp_transports()
    };
    assert_eq!(v2(json!({ "http": {}, "stdio": {} })), McpTransports { http: Supported, sse: Unsupported, stdio: Supported });
    assert_eq!(v2(json!({ "stdio": {} })), McpTransports { http: Unsupported, sse: Unsupported, stdio: Supported });
    assert_eq!(v2(json!({ "http": {} })), McpTransports { http: Supported, sse: Unsupported, stdio: Unsupported });
    assert_eq!(v2(json!({ "sse": {} })).sse, Supported);
    let no_mcp = negotiated(json!({ "protocolVersion": 2, "info": { "name": "echo" }, "capabilities": { "session": {} } }));
    assert_eq!(no_mcp.mcp_transports(), McpTransports { http: Unknown, sse: Unknown, stdio: Unknown });
}

#[test]
fn a_v2_prompt_ends_when_the_session_goes_idle() {
    let wire = v2();
    wire.outgoing(json!({ "jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": { "sessionId": "s", "prompt": [] } }));
    assert!(wire.incoming(json!({ "jsonrpc": "2.0", "id": 5, "result": {} })).is_empty(), "accepted is not the end");
    assert!(wire.incoming(update(json!({ "sessionUpdate": "state_update", "state": "running" }))).is_empty());
    let usage = json!({ "totalTokens": 12, "inputTokens": 9, "outputTokens": 3 });
    let end = wire.incoming(update(json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "cancelled", "usage": usage })));
    assert_eq!(end, [json!({ "jsonrpc": "2.0", "id": 5, "result": { "stopReason": "cancelled", "_meta": { PROMPT_USAGE: usage } } })]);

    // `idle` before the acknowledgement: the prompt still ends once, with the idle usage, and a
    // late acknowledgement carrying usage of its own is dropped, so usage records exactly once.
    wire.outgoing(json!({ "jsonrpc": "2.0", "id": 6, "method": "session/prompt", "params": { "sessionId": "s", "prompt": [] } }));
    let end = wire.incoming(update(json!({ "sessionUpdate": "state_update", "state": "idle", "usage": usage })));
    assert_eq!(end, [json!({ "jsonrpc": "2.0", "id": 6, "result": { "stopReason": "end_turn", "_meta": { PROMPT_USAGE: usage } } })]);
    assert!(wire.incoming(json!({ "jsonrpc": "2.0", "id": 6, "result": { "usage": usage } })).is_empty());
    assert!(wire.incoming(update(json!({ "sessionUpdate": "state_update", "state": "idle", "usage": usage }))).is_empty());

    // A refused prompt fails as in V1.
    wire.outgoing(json!({ "jsonrpc": "2.0", "id": 7, "method": "session/prompt", "params": { "sessionId": "s", "prompt": [] } }));
    let refused = json!({ "jsonrpc": "2.0", "id": 7, "error": { "code": -32603, "message": "busy" } });
    assert_eq!(wire.incoming(refused.clone()), [refused]);
    assert!(wire.incoming(update(json!({ "sessionUpdate": "state_update", "state": "idle" }))).is_empty());
}

#[test]
fn a_v2_tool_call_starts_at_its_first_update_and_ends_with_its_streamed_content() {
    let wire = v2();
    let start = wire.incoming(update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "name": "read", "title": "Read a", "kind": "read", "status": "pending" })));
    assert_eq!(start.len(), 1);
    assert_eq!(start[0]["params"]["update"]["sessionUpdate"], "tool_call");
    assert_eq!(start[0]["params"]["update"]["title"], "Read a");
    let chunk = json!({ "type": "content", "content": { "type": "text", "text": "line" } });
    assert!(wire.incoming(update(json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": chunk }))).is_empty());
    // One file's bare hunks gain the Git headers that name it (T3 Code's `acpToolCallDiffPatch`).
    let diff = json!({ "type": "diff", "changes": [{ "operation": "modify", "path": "/w/a" }], "patch": { "format": "git_patch", "text": "@@ -1 +1 @@\n-a\n+b" } });
    wire.incoming(update(json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": diff })));
    let snippet = json!({ "type": "diff", "changes": [], "patch": { "format": "snippet", "text": "-a\n+b" } });
    wire.incoming(update(json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": snippet })));
    let done = wire.incoming(update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed" })));
    let done = &done[0]["params"]["update"];
    assert_eq!(done["sessionUpdate"], "tool_call_update");
    assert_eq!(done["content"][0], chunk);
    assert_eq!(
        done["content"][1]["content"]["text"],
        "diff --git \"a//w/a\" \"b//w/a\"\n--- \"a//w/a\"\n+++ \"b//w/a\"\n@@ -1 +1 @@\n-a\n+b"
    );
    assert_eq!(done["content"][1]["_meta"][DIFF], true, "drawn as a diff");
    assert_eq!(done["content"][2]["content"]["text"], "-a\n+b");
    assert_eq!(done["content"][2]["_meta"][UNPREVIEWABLE], true, "a snippet has no line to draw from");

    // A call first seen already finished starts and ends.
    let both =
        wire.incoming(update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "u", "status": "failed", "rawOutput": "no" })));
    let kinds: Vec<_> = both.iter().map(|m| m["params"]["update"]["sessionUpdate"].clone()).collect();
    assert_eq!(kinds, [json!("tool_call"), json!("tool_call_update")]);
}

#[test]
fn a_v2_whole_message_is_one_chunk_marked_whole() {
    let wire = v2();
    let text = |t: &str| json!({ "type": "text", "text": t });
    let whole =
        wire.incoming(update(json!({ "sessionUpdate": "agent_message", "messageId": "m2", "content": [text("one"), text("two")] })));
    assert_eq!(
        whole[0]["params"]["update"],
        json!({ "sessionUpdate": "agent_message_chunk", "messageId": "m2", "content": text("one\ntwo"), "_meta": { WHOLE_MESSAGE: true } })
    );
    assert!(wire.incoming(update(json!({ "sessionUpdate": "agent_message", "messageId": "m3" }))).is_empty(), "no content changes nothing");
}

#[test]
fn a_whole_message_shows_t3_codes_placeholders_for_what_is_not_text() {
    let wire = v2();
    let content = json!([
        { "type": "text", "text": "Here:" },
        { "type": "image", "mimeType": "image/png", "data": "AAAA", "uri": "file:///w/shot.png" },
        { "type": "image", "data": "AAAA", "uri": "data:image/png;base64,AAAA" },
        { "type": "resource_link", "name": "spec.md", "title": " Spec ", "description": "The plan", "uri": "file:///w/spec.md" },
        { "type": "resource_link", "name": "", "uri": "" },
        { "type": "audio", "mimeType": "audio/wav", "data": "AAAA" },
        { "type": "resource", "resource": { "uri": "file:///w/a.bin", "mimeType": "application/octet-stream", "blob": "AAAA" } },
        { "type": "resource", "resource": { "uri": "file:///w/a.txt", "text": "inline" } },
    ]);
    let whole = wire.incoming(update(json!({ "sessionUpdate": "agent_message", "messageId": "m4", "content": content })));
    // What T3 Code's `acpContentBlockDisplayText` gives for the same blocks.
    assert_eq!(
        whole[0]["params"]["update"]["content"]["text"],
        "Here:\n[ACP image (image/png): file:///w/shot.png]\n[ACP image (unknown type)]\nSpec: The plan\nfile:///w/spec.md\nresource\n\
         [ACP audio (audio/wav)]\n[ACP binary resource (application/octet-stream): file:///w/a.bin]\ninline"
    );
}

#[test]
fn a_whole_message_keeps_a_refusals_explanation() {
    let wire = v2();
    let content = json!([
        { "type": "text", "text": "Here:" },
        { "type": "refusal", "refusal": "I can't help with that. Try rephrasing." },
    ]);
    let whole = wire.incoming(update(json!({ "sessionUpdate": "agent_message", "messageId": "m5", "content": content })));
    assert_eq!(whole[0]["params"]["update"]["content"]["text"], "Here:\nI can't help with that. Try rephrasing.");
}

#[test]
fn a_long_agent_answer_keeps_its_end() {
    // Past the old 65,536 character bound, streamed and whole alike.
    let long = format!("{}the end", "x".repeat(65_536));
    let block = agent_client_protocol::schema::v1::ContentBlock::Text(agent_client_protocol::schema::v1::TextContent::new(long.clone()));
    assert_eq!(chunk_text(&block), long);
    let wire = v2();
    for kind in ["agent_message", "agent_thought"] {
        let whole = wire.incoming(update(json!({ "sessionUpdate": kind, "messageId": "m6",
            "content": [{ "type": "text", "text": long }] })));
        assert_eq!(whole[0]["params"]["update"]["content"]["text"], long, "{kind}");
    }
}

#[test]
fn a_v1_prompt_answer_keeps_its_usage_in_meta() {
    let wire = negotiated(json!({ "protocolVersion": 1, "agentInfo": { "name": "glm", "version": "1" }, "agentCapabilities": {} }));
    let usage = json!({ "totalTokens": 150, "inputTokens": 120, "outputTokens": 30, "cachedReadTokens": 100 });
    let line = json!({ "jsonrpc": "2.0", "id": 4, "result": { "stopReason": "end_turn", "usage": usage, "_meta": { "x": 1 } } });
    assert!(may_carry_prompt_usage(&line.to_string()));
    assert_eq!(
        wire.incoming(line),
        [json!({ "jsonrpc": "2.0", "id": 4, "result": { "stopReason": "end_turn", "_meta": { "x": 1, PROMPT_USAGE: usage } } })]
    );
    let other = json!({ "jsonrpc": "2.0", "id": 5, "result": { "usage": usage } });
    assert_eq!(wire.incoming(other.clone()), [other], "only a prompt answer");
}

#[test]
fn a_v2_permission_request_names_its_subject_as_the_tool_call() {
    let wire = v2();
    let asked = wire.incoming(json!({ "jsonrpc": "2.0", "id": "p1", "method": "session/request_permission", "params": {
        "sessionId": "s", "title": "Run ls", "subject": { "type": "command", "command": "ls", "cwd": "/w" },
        "options": [{ "optionId": "y", "name": "Allow", "kind": "allow_once" }] } }));
    let call = &asked[0]["params"]["toolCall"];
    assert_eq!((call["toolCallId"].as_str(), call["kind"].as_str(), call["title"].as_str()), (Some("p1"), Some("execute"), Some("Run ls")));
    assert_eq!(call["rawInput"]["command"], "ls");
    let parsed: agent_client_protocol::schema::v1::RequestPermissionRequest = serde_json::from_value(asked[0]["params"].clone()).unwrap();
    assert_eq!(parsed.options.len(), 1);
}

#[test]
fn v2_modes_come_from_the_mode_option_and_set_mode_writes_it() {
    let wire = negotiated(json!({ "protocolVersion": 2, "info": { "name": "echo", "version": "1" } }));
    wire.outgoing(json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": "/w" } }));
    let created = wire.incoming(json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s", "configOptions": [
        { "configId": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "ask",
          "options": [{ "value": "ask", "name": "Ask" }, { "value": "yolo", "name": "Yolo" }] }] } }));
    let created: agent_client_protocol::schema::v1::NewSessionResponse = serde_json::from_value(created[0]["result"].clone()).unwrap();
    let modes = created.modes.expect("modes");
    assert_eq!(modes.available_modes.iter().map(|m| m.id.to_string()).collect::<Vec<_>>(), ["ask", "yolo"]);
    assert_eq!(created.config_options.unwrap()[0].id.to_string(), "mode");

    let set =
        wire.outgoing(json!({ "jsonrpc": "2.0", "id": 2, "method": "session/set_mode", "params": { "sessionId": "s", "modeId": "yolo" } }));
    assert_eq!(set.to_agent[0]["method"], "session/set_config_option");
    assert_eq!(set.to_agent[0]["params"], json!({ "sessionId": "s", "configId": "mode", "value": "yolo", "type": "id" }));
    let answer = wire.incoming(json!({ "jsonrpc": "2.0", "id": 2, "result": { "configOptions": [] } }));
    assert_eq!(answer[0]["result"], json!({}));

    // A session without a mode option: set_mode is answered here, never sent.
    let other = wire
        .outgoing(json!({ "jsonrpc": "2.0", "id": 3, "method": "session/set_mode", "params": { "sessionId": "other", "modeId": "yolo" } }));
    assert!(other.to_agent.is_empty());
    assert_eq!(other.to_client[0]["error"]["code"], -32601);
}

#[test]
fn a_v2_snippet_with_old_and_new_text_is_an_edit() {
    // Each expectation is what T3 Code's `acpToolCallSnippetEdit` answers for the same content, run in node:
    // the call's one diff, a `snippet`, with both texts, is `{ oldStr, newStr }`; anything else is not.
    let diff_of = |content: Value| {
        let wire = v2();
        for item in content.as_array().unwrap() {
            wire.incoming(update(json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": item })));
        }
        let done = wire.incoming(update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed" })));
        let content: Vec<agent_client_protocol::schema::v1::ToolCallContent> =
            serde_json::from_value(done[0]["params"]["update"]["content"].clone()).unwrap();
        crate::acp::diff::content_diff(Some(&content))
    };
    let snippet = |extra: Value| {
        let mut diff = json!({ "type": "diff", "changes": [], "patch": { "format": "snippet", "text": "-a\n+b" } });
        diff.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        diff
    };
    // T3: { oldStr: "a\n", newStr: "b\nc" }.
    assert_eq!(diff_of(json!([snippet(json!({ "oldText": "a\n", "newText": "b\nc" }))])).as_deref(), Some("-a\n+b\n+c"));
    // T3: { oldStr: "", newStr: "b" }; other content does not count.
    let text = json!({ "type": "content", "content": { "type": "text", "text": "t" } });
    assert_eq!(diff_of(json!([text, snippet(json!({ "oldText": "", "newText": "b" }))])).as_deref(), Some("+b"));
    // T3: undefined, and the snippet leaves the call unpreviewed.
    assert_eq!(diff_of(json!([snippet(json!({ "oldText": "a" }))])), None);
    let patch =
        json!({ "type": "diff", "changes": [], "patch": { "format": "git_patch", "text": "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n" } });
    assert_eq!(diff_of(json!([snippet(json!({ "oldText": "a", "newText": "b" })), patch])), None);
}
