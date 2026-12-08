// Dependency-free tests for the bundled extension and its fake Pi API.
import assert from "node:assert/strict";
import test from "node:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const extensionPath = process.env.KOKO_PI_EXTENSION_TEST_PATH ?? process.argv[2] ?? new URL('./extension.ts', import.meta.url).pathname;
const { default: loadExtension } = await import(pathToFileURL(extensionPath));

function fakePi(initialMode = "supervised", configuredTools, policy = {}) {
  process.env.KOKO_PI_PERMISSION_MODE = initialMode;
  if (configuredTools) process.env.KOKO_PI_APP_TOOLS = JSON.stringify(configuredTools);
  else delete process.env.KOKO_PI_APP_TOOLS;
  if (policy.systemPrompt) process.env.KOKO_PI_SYSTEM_PROMPT = policy.systemPrompt;
  else delete process.env.KOKO_PI_SYSTEM_PROMPT;
  if (policy.noBootstrap) process.env.KOKO_PI_NO_BOOTSTRAP = "1";
  else delete process.env.KOKO_PI_NO_BOOTSTRAP;
  if (policy.coordinatorOnly) process.env.KOKO_PI_COORDINATOR_ONLY = "1";
  else delete process.env.KOKO_PI_COORDINATOR_ONLY;
  if (policy.deniedTools) process.env.KOKO_PI_DENIED_TOOLS = JSON.stringify(policy.deniedTools);
  else delete process.env.KOKO_PI_DENIED_TOOLS;
  if (policy.allowedMcpServers) process.env.KOKO_PI_ALLOWED_MCP_SERVERS = JSON.stringify(policy.allowedMcpServers);
  else delete process.env.KOKO_PI_ALLOWED_MCP_SERVERS;
  const commands = new Map();
  const tools = new Map();
  const handlers = new Map();
  const pi = {
    getAllTools: () => policy.toolInfos ?? [],
    getCommands: () => policy.commands ?? [],
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
  };
  loadExtension(pi);
  return { commands, tools, handlers };
}

function context(select) {
  return {
    mode: "rpc",
    hasUI: true,
    signal: new AbortController().signal,
    ui: {
      select,
      input: async () => undefined,
    },
  };
}

test("registers the handshake, mode control, and thread-scoped tools", () => {
  const harness = fakePi();
  assert.equal(harness.commands.get("koko-extension").description, "Koko extension protocol 1");
  assert.ok(harness.commands.has("koko-permission-mode"));
  assert.deepEqual([...harness.tools.keys()], [
    "koko_thread_context",
    "koko_workspace_diff",
    "koko_read_file",
    "koko_list_files",
    "koko_runtime_tasks",
    "koko_list_terminals",
    "koko_read_terminal",
  ]);
});

test("native Koko tools are exposed only for a configured bridge", () => {
  const definitions = [
    {
      name: "koko_threads_search",
      description: "Find persisted threads.",
      parameters: { type: "object", properties: { query: { type: ["string", "null"] } }, additionalProperties: false },
    },
    {
      name: "koko_thread_read",
      description: "Read a persisted thread.",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string", format: "uuid" } },
        required: ["thread_id"],
        additionalProperties: false,
      },
    },
    {
      name: "koko_thread_send",
      description: "Send a durable message.",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string" }, message: { type: "string", minLength: 1 } },
        required: ["thread_id", "message"],
        additionalProperties: false,
      },
    },
    {
      name: "koko_agent_delegate",
      description: "Delegate bounded work.",
      parameters: {
        type: "object",
        properties: { task: { type: "string", minLength: 1 }, provider: { enum: ["pi", "omp"] } },
        required: ["task"],
        additionalProperties: false,
      },
    },
  ];
  const harness = fakePi("supervised", definitions);
  assert.deepEqual([...harness.tools.keys()], definitions.map((tool) => tool.name));
  for (const definition of definitions) {
    const registered = harness.tools.get(definition.name);
    assert.equal(registered.description, definition.description);
    assert.deepEqual(registered.parameters, definition.parameters);
  }
});

test("configured bridge rejects names that the daemon bridge cannot serve", () => {
  const harness = fakePi("supervised", [
    { name: "third_party_tool", description: "Unsafe", parameters: { type: "object" } },
    { name: "koko_thread_read", description: "Read", parameters: { type: "object" } },
  ]);
  assert.deepEqual([...harness.tools.keys()], ["koko_thread_read"]);
});

test("configured HTML tools retain schemas, route requests, and allow rendering time", async () => {
  const definitions = ["koko_html_preview", "koko_html_publish"].map((name) => ({
    name,
    description: `HTML tool ${name}`,
    parameters: { type: "object", properties: { html: { type: "string" } }, required: ["html"] },
  }));
  const harness = fakePi("supervised", definitions, { coordinatorOnly: true });
  assert.deepEqual([...harness.tools.keys()], definitions.map((definition) => definition.name));
  for (const definition of definitions) {
    const tool = harness.tools.get(definition.name);
    assert.deepEqual(tool.parameters, definition.parameters);
    const args = { html: "<button>Chart</button>" };
    const content = definition.name === "koko_html_preview"
      ? [{ type: "text", text: "Preview ready" }, { type: "image", mimeType: "image/png", data: "preview-image" }]
      : [{ type: "text", text: "Published inline" }];
    const result = await tool.execute("html-call", args, undefined, undefined, {
      mode: "rpc",
      hasUI: true,
      ui: {
        input: async (title, _prompt, options) => {
          assert.equal(options.timeout, undefined, "the daemon owns the call deadline");
          assert.match(title, /^koko_app_tool_request:/);
          const request = JSON.parse(Buffer.from(title.split(":")[1], "base64url").toString());
          assert.equal(request.name, definition.name);
          assert.equal(request.toolCallId, "html-call");
          assert.deepEqual(request.arguments, args);
          return Buffer.from(JSON.stringify({ version: 1, success: true, data: { _koko_content: content } })).toString("base64url");
        },
      },
    });
    assert.deepEqual(result.content, content);
    assert.equal(await harness.handlers.get("tool_call")({ toolName: definition.name, input: args }, context()), undefined);
  }
  for (const toolName of ["edit", "write", "bash"]) {
    const denied = await harness.handlers.get("tool_call")({ toolName, input: {} }, context());
    assert.equal(denied.block, true, `${toolName} remains unavailable to coordinators`);
  }
});

test("ordinary tool registration does not install coordinator guidance", async () => {
  const withoutBridge = fakePi();
  const hook = withoutBridge.handlers.get("before_agent_start");
  assert.equal(typeof hook, "function");
  assert.equal(await hook({ systemPrompt: "native" }), undefined);
});

test("coordinator system prefix stays stable while its history marker is added once", async () => {
  const withBridge = fakePi("supervised", [], { systemPrompt: "Use koko_thread_send for durable routing." });
  const hook = withBridge.handlers.get("before_agent_start");
  assert.deepEqual(await hook({ systemPrompt: "native" }), {
    message: {
      customType: "koko-coordinator-bootstrap-v1",
      content: "Use koko_thread_send for durable routing.",
      display: false,
    },
    systemPrompt: "native\n\nUse koko_thread_send for durable routing.",
  });
  assert.deepEqual(await hook({ systemPrompt: "native" }), {
    systemPrompt: "native\n\nUse koko_thread_send for durable routing.",
  });
});

test("a guide-only session repeats the guide in the system prompt without a history message", async () => {
  const guideOnly = fakePi("supervised", [], { systemPrompt: "Koko guide.", noBootstrap: true });
  await guideOnly.handlers.get("session_start")({}, { sessionManager: { getBranch: () => [] } });
  const hook = guideOnly.handlers.get("before_agent_start");
  assert.deepEqual(await hook({ systemPrompt: "native" }), { systemPrompt: "native\n\nKoko guide." });
  assert.deepEqual(await hook({ systemPrompt: "native" }), { systemPrompt: "native\n\nKoko guide." });
});

test("saved coordinator sessions backfill only when the durable marker is absent", async () => {
  const oldCoordinator = fakePi("supervised", [], { systemPrompt: "Coordinator role." });
  await oldCoordinator.handlers.get("session_start")({}, { sessionManager: { getBranch: () => [] } });
  assert.equal((await oldCoordinator.handlers.get("before_agent_start")({ systemPrompt: "native" })).message.customType, "koko-coordinator-bootstrap-v1");

  const bootstrappedCoordinator = fakePi("supervised", [], { systemPrompt: "Coordinator role." });
  await bootstrappedCoordinator.handlers.get("session_start")({}, {
    sessionManager: {
      getBranch: () => [{ type: "custom_message", customType: "koko-coordinator-bootstrap-v1", content: "Coordinator role." }],
    },
  });
  assert.deepEqual(await bootstrappedCoordinator.handlers.get("before_agent_start")({ systemPrompt: "native" }), {
    systemPrompt: "native\n\nCoordinator role.",
  });
  await bootstrappedCoordinator.handlers.get("session_tree")({}, {
    sessionManager: {
      getBranch: () => [{ type: "custom_message", customType: "koko-coordinator-bootstrap-v1", content: "stale role" }],
    },
  });
  assert.equal((await bootstrappedCoordinator.handlers.get("before_agent_start")({ systemPrompt: "native" })).message.content, "Coordinator role.");
});

test("routing guidance does not change supervised tool permissions", async () => {
  const harness = fakePi("supervised", [], { systemPrompt: "Koko routing guidance." });
  let prompts = 0;
  const result = await harness.handlers.get("tool_call")(
    { toolName: "bash", toolCallId: "bash-1", input: { command: "pwd" } },
    context(async () => {
      prompts += 1;
      return "Deny";
    }),
  );
  assert.equal(prompts, 1);
  assert.equal(result.block, true);
});

test("coordinator policy blocks third-party extension tools", async () => {
  const harness = fakePi(
    "full_access",
    [{ name: "koko_thread_read", description: "Read", parameters: { type: "object" } }],
    { coordinatorOnly: true },
  );
  const blocked = await harness.handlers.get("tool_call")(
    { toolName: "third_party_extension", toolCallId: "extension-1", input: {} },
    context(async () => "Deny"),
  );
  assert.deepEqual(blocked, { block: true, reason: "Koko coordinator policy permits only Koko tools and read-only file tools." });
});

test("supervised gates shell and remembers only an exact always grant", async () => {
  const harness = fakePi("supervised");
  let prompts = 0;
  const ctx = context(async () => {
    prompts += 1;
    return "Always allow this exact call";
  });
  const toolCall = harness.handlers.get("tool_call");

  assert.equal(await toolCall({ toolName: "read", toolCallId: "r1", input: { path: "a" } }, ctx), undefined);
  assert.equal(await toolCall({ toolName: "bash", toolCallId: "b1", input: { command: "pwd" } }, ctx), undefined);
  assert.equal(await toolCall({ toolName: "bash", toolCallId: "b2", input: { command: "pwd" } }, ctx), undefined);
  assert.equal(prompts, 1);
  assert.equal(await toolCall({ toolName: "bash", toolCallId: "b3", input: { command: "ls" } }, ctx), undefined);
  assert.equal(prompts, 2);
});

test("mode changes clear exact grants and accept edits without prompting", async () => {
  const harness = fakePi("supervised");
  let prompts = 0;
  const ctx = context(async () => {
    prompts += 1;
    return "Always allow this exact call";
  });
  const toolCall = harness.handlers.get("tool_call");
  await toolCall({ toolName: "bash", toolCallId: "b1", input: { command: "pwd" } }, ctx);
  await harness.commands.get("koko-permission-mode").handler("accept_edits", ctx);
  assert.equal(await toolCall({ toolName: "write", toolCallId: "w1", input: { path: "a", content: "x" } }, ctx), undefined);
  await toolCall({ toolName: "bash", toolCallId: "b2", input: { command: "pwd" } }, ctx);
  assert.equal(prompts, 2);
});

test("an approval from an older mode cannot restore a cleared grant", async () => {
  const harness = fakePi("supervised");
  let resolveApproval;
  const pendingChoice = new Promise((resolve) => {
    resolveApproval = resolve;
  });
  const toolCall = harness.handlers.get("tool_call");
  const pending = toolCall(
    { toolName: "bash", toolCallId: "b1", input: { command: "pwd" } },
    context(async () => pendingChoice),
  );
  await harness.commands.get("koko-permission-mode").handler("full_access");
  await harness.commands.get("koko-permission-mode").handler("supervised");
  resolveApproval("Always allow this exact call");
  assert.deepEqual(await pending, {
    block: true,
    reason: "Koko permission mode changed while approval was pending.",
  });

  let prompted = false;
  await toolCall(
    { toolName: "bash", toolCallId: "b2", input: { command: "pwd" } },
    context(async () => {
      prompted = true;
      return "Deny";
    }),
  );
  assert.equal(prompted, true);
});

test("exact-call grant cache stays bounded", async () => {
  const harness = fakePi("supervised");
  let prompts = 0;
  const ctx = context(async () => {
    prompts += 1;
    return "Always allow this exact call";
  });
  const toolCall = harness.handlers.get("tool_call");
  for (let index = 0; index < 257; index += 1) {
    await toolCall({ toolName: "bash", toolCallId: `b${index}`, input: { command: `echo ${index}` } }, ctx);
  }
  await toolCall({ toolName: "bash", toolCallId: "again", input: { command: "echo 0" } }, ctx);
  assert.equal(prompts, 258);
});

test("denial and cancellation block the tool", async () => {
  const harness = fakePi("supervised");
  const toolCall = harness.handlers.get("tool_call");
  const denied = await toolCall(
    { toolName: "bash", toolCallId: "b1", input: { command: "rm file" } },
    context(async () => "Deny"),
  );
  assert.equal(denied.block, true);
  const cancelled = await toolCall(
    { toolName: "custom", toolCallId: "c1", input: {} },
    context(async () => undefined),
  );
  assert.equal(cancelled.block, true);
});

test("approval bridge failures block the tool", async () => {
  const harness = fakePi("supervised");
  const result = await harness.handlers.get("tool_call")(
    { toolName: "bash", toolCallId: "b1", input: { command: "pwd" } },
    context(async () => {
      throw new Error("bridge closed");
    }),
  );
  assert.deepEqual(result, { block: true, reason: "Koko could not complete the permission check." });
});

test("app tools use the native UI bridge and decode success", async () => {
  const harness = fakePi("supervised");
  let title;
  const ctx = {
    mode: "rpc",
    hasUI: true,
    ui: {
      input: async (nextTitle) => {
        title = nextTitle;
        return Buffer.from(JSON.stringify({ version: 1, success: true, data: { text: "ok" } })).toString("base64url");
      },
    },
  };
  const result = await harness.tools.get("koko_read_file").execute(
    "tool-1",
    { path: "README.md" },
    new AbortController().signal,
    undefined,
    ctx,
  );
  assert.match(title, /^koko_app_tool_request:/);
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), { text: "ok" });
});

test("app tool failures and missing RPC UI fail closed", async () => {
  const harness = fakePi("full_access");
  const tool = harness.tools.get("koko_thread_context");
  await assert.rejects(
    tool.execute("tool-1", {}, undefined, undefined, { mode: "print", hasUI: false, ui: {} }),
    /require a Koko RPC session/,
  );
  await assert.rejects(
    tool.execute("tool-2", {}, undefined, undefined, {
      mode: "rpc",
      hasUI: true,
      ui: {
        input: async () =>
          Buffer.from(JSON.stringify({ version: 1, success: false, error: "stale turn" })).toString("base64url"),
      },
    }),
    /stale turn/,
  );
});

const validationModule = process.env.KOKO_PI_VALIDATION_MODULE;
if (validationModule) {
  test("plain schemas pass Pi's real tool argument validator", async () => {
    const { validateToolArguments } = await import(pathToFileURL(validationModule));
    const harness = fakePi("supervised");
    const samples = {
      koko_thread_context: {},
      koko_workspace_diff: { turn_id: "turn-1", path: "src", include_patch: true },
      koko_read_file: { path: "README.md", max_bytes: 4096 },
      koko_list_files: { path: "src" },
      koko_runtime_tasks: {},
      koko_list_terminals: {},
      koko_read_terminal: { terminal_id: "terminal-1", max_bytes: 4096 },
    };
    for (const [name, args] of Object.entries(samples)) {
      const tool = harness.tools.get(name);
      assert.deepEqual(validateToolArguments(tool, { name, arguments: args }), args);
    }
    assert.throws(
      () =>
        validateToolArguments(harness.tools.get("koko_read_file"), {
          name: "koko_read_file",
          arguments: { path: "README.md", unexpected: true },
        }),
      /Validation failed/,
    );
  });
}

test("human waits and approvals leave deadlines to Koko", async () => {
  for (const name of ["koko_ask_user", "koko_request_pick", "koko_request_secret", "koko_html_publish", "koko_note_create"]) {
    const harness = fakePi("full_access", [{ name, description: name, parameters: { type: "object", properties: {} } }]);
    const ctx = context();
    ctx.ui.input = async (_title, _placeholder, options) => {
      assert.equal(options.timeout, undefined, name);
      return Buffer.from(JSON.stringify({ version: 1, success: true, data: { status: "answered" } })).toString("base64url");
    };
    await harness.tools.get(name).execute("human-wait", { await_answer: true, deadline_seconds: 30 }, undefined, undefined, ctx);
  }
});

test("Coordinator permits only MCP tools owned by allowed servers", async () => {
  const toolInfos = [
    { name: "mcp__memory_lookup", sourceInfo: { source: "mcp" }, mcpServerName: "memory" },
    { name: "mcp__other_lookup", sourceInfo: { source: "mcp" }, mcpServerName: "other" },
    { name: "mcp__memory_spoof", sourceInfo: { source: "extension" }, mcpServerName: "memory" },
  ];
  const harness = fakePi("full_access", [], { coordinatorOnly: true, allowedMcpServers: ["memory"], toolInfos });
  const call = harness.handlers.get("tool_call");
  const event = (name) => ({ toolName: name, toolCallId: "t1", input: {} });
  assert.equal(await call(event("mcp__memory_lookup"), context()), undefined);
  for (const name of ["mcp__other_lookup", "mcp__memory_spoof", "mcp__memory_unknown", "bash"])
    assert.equal((await call(event(name), context())).block, true, name);
  const regular = fakePi("full_access", [], { allowedMcpServers: ["memory"], toolInfos });
  assert.equal(await regular.handlers.get("tool_call")(event("mcp__other_lookup"), context()), undefined);
});

async function skillCommands(skills) {
  const directory = await mkdtemp(join(tmpdir(), "koko-skills-"));
  const commands = [];
  for (const [name, body] of Object.entries(skills)) {
    const path = join(directory, `${name}.md`);
    await writeFile(path, `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`);
    commands.push({ name: `skill:${name}`, source: "skill", sourceInfo: { path } });
  }
  return { commands, directory };
}

test("every selected skill reaches the model, not only the leading one", async () => {
  const { commands, directory } = await skillCommands({ alpha: "Alpha rules.", beta: "Beta rules.", gamma: "Gamma rules." });
  const input = fakePi("full_access", [], { commands }).handlers.get("input");

  const transformed = await input({ text: "/skill:alpha /skill:beta /skill:gamma fix the parser", images: [] }, context());
  assert.equal(transformed.action, "transform");
  const [lead, ...rest] = transformed.text.split("\n\n<skill ");
  assert.equal(lead, "/skill:alpha fix the parser");
  assert.equal(rest.length, 2);
  assert.equal(rest[0], `name="beta" location="${join(directory, "beta.md")}">\nReferences are relative to ${directory}.\n\nBeta rules.\n</skill>`);
  assert.match(rest[1], /^name="gamma" .*Gamma rules\.\n<\/skill>$/s);
  assert.doesNotMatch(transformed.text, /description: /);

  // One skill is Pi's own business, as is text that is not a skill command.
  assert.equal(await input({ text: "/skill:alpha fix it" }, context()), undefined);
  assert.equal(await input({ text: "please /skill:alpha /skill:beta" }, context()), undefined);
  // A skill Pi does not know stays in the text instead of vanishing.
  const unknown = await input({ text: "/skill:alpha /skill:nope do it" }, context());
  assert.equal(unknown, undefined);
  const mixed = await input({ text: "/skill:alpha /skill:nope /skill:beta do it" }, context());
  assert.match(mixed.text, /^\/skill:alpha \/skill:nope do it\n\n<skill name="beta"/);
});

test("an unreadable skill is reported without its path", async () => {
  const { commands, directory } = await skillCommands({ alpha: "Alpha rules.", beta: "Beta rules." });
  await rm(join(directory, "beta.md"));
  const notices = [];
  const input = fakePi("full_access", [], { commands }).handlers.get("input");
  const ctx = { ...context(), ui: { notify: (message, level) => notices.push({ message, level }) } };
  await input({ text: "/skill:alpha /skill:beta go", images: [] }, ctx);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "error");
  assert.match(notices[0].message, /could not read the skill beta/);
  assert.doesNotMatch(notices[0].message, new RegExp(directory.replaceAll("\\", "\\\\")));
  assert.doesNotMatch(notices[0].message, /\.md|\//);
});

test("an untrusted project is reported once; a trusted or declined one is not", async () => {
  const root = await mkdtemp(join(tmpdir(), "koko-trust-"));
  const agentDir = join(root, "agent");
  const declinedParent = join(root, "declined");
  const declinedChild = join(declinedParent, "child");
  const decided = join(root, "decided");
  const undecided = join(root, "undecided");
  for (const folder of [agentDir, declinedChild, decided, undecided]) await mkdir(folder, { recursive: true });
  const real = (folder) => realpathSync(folder);
  // A declined folder and a trusted one; a folder inside the declined one has no entry of its own.
  await writeFile(
    join(agentDir, "trust.json"),
    JSON.stringify({ [real(declinedParent)]: false, [real(decided)]: true }),
  );
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const notices = [];
    const ctx = (trusted, cwd) => ({ cwd, isProjectTrusted: () => trusted, ui: { notify: (message, level) => notices.push({ message, level }) } });
    const run = async (trusted, cwd) => {
      notices.length = 0;
      await fakePi().handlers.get("before_agent_start")({ systemPrompt: "native" }, ctx(trusted, cwd));
      return notices.length;
    };
    assert.equal(await run(true, undecided), 0, "trusted");
    assert.equal(await run(false, declinedParent), 0, "declined folder");
    assert.equal(await run(false, declinedChild), 0, "a folder inside a declined one");
    assert.equal(await run(false, undecided), 1, "undecided folder");
    assert.equal(notices[0].level, "warning");
    assert.match(notices[0].message, /isn't trusted/);
    assert.equal(await run(false, join(root, "does-not-exist")), 1, "an unknown folder is undecided");
    // Once per session.
    const hook = fakePi().handlers.get("before_agent_start");
    notices.length = 0;
    await hook({ systemPrompt: "native" }, ctx(false, undecided));
    await hook({ systemPrompt: "native" }, ctx(false, undecided));
    assert.equal(notices.length, 1);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});
