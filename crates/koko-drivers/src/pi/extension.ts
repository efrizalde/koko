// Bundled Koko extension for Pi RPC sessions.
//
// Keep this file dependency-free: the driver stages it in a private temporary
// directory, so package-relative imports would not resolve reliably. Node
// built-ins are fine.

import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const PROTOCOL_VERSION = 1;
const COMMAND_SENTINEL = "koko-extension";
const MODE_COMMAND = "koko-permission-mode";
const PERMISSION_PREFIX = "koko_permission_request:";
const APP_TOOL_PREFIX = "koko_app_tool_request:";
const CONTENT_KEY = "_koko_content";
const COORDINATOR_BOOTSTRAP_TYPE = "koko-coordinator-bootstrap-v1";
const MAX_EXACT_CALL_GRANTS = 256;
const MAX_APP_ARGUMENT_BYTES = 768 * 1024;
const MAX_PERMISSION_INPUT_BYTES = 192 * 1024;

const ALLOW_ONCE = "Allow once";
const ALLOW_ALWAYS = "Always allow this exact call";
const DENY = "Deny";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
// What a project Coordinator may still call besides Koko's tools: the read-only
// built-ins of Pi and Oh My Pi (glob and web_search exist only in Oh My Pi).
const LEAD_READ_ONLY_TOOLS = new Set([...READ_ONLY_TOOLS, "glob", "web_search"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const APP_TOOL_NAMES = new Set([
  "koko_thread_context",
  "koko_workspace_diff",
  "koko_read_file",
  "koko_list_files",
  "koko_runtime_tasks",
  "koko_project_map",
  "koko_project_memory",
  "koko_list_terminals",
  "koko_read_terminal",
  "koko_html_preview",
  "koko_html_publish",
  "koko_threads_search",
  "koko_thread_read",
  "koko_thread_send",
  "koko_thread_rename",
  "koko_schedule_list",
  "koko_schedule_propose",
  "koko_schedule_pause",
  "koko_schedule_delete",
  "koko_agent_capabilities",
  "koko_agent_delegate",
  "koko_agent_status",
  "koko_agent_cancel",
  "koko_agent_wait",
  "koko_pending_questions",
  "koko_answer_question",
  "koko_thread_interrupt",
  "koko_computer_apps",
  "koko_computer_observe",
  "koko_computer_act",
  "koko_computer_screenshot",
  "koko_computer_help",
  "koko_computer_note",
  "koko_browser_open",
  "koko_browser_read",
  "koko_browser_act",
  "koko_browser_screenshot",
  "koko_browser_script",
  "koko_notes_search",
  "koko_note_read",
  "koko_note_create",
  "koko_note_append",
  "koko_note_update",
  "koko_tasks_list",
  "koko_task_read",
  "koko_task_create",
  "koko_task_update",
  "koko_task_claim",
  "koko_request_secret",
  "koko_request_login",
  "koko_ask_user",
  "koko_request_permission",
  "koko_run_in_terminal",
  "koko_request_pick",
  "koko_git",
  "koko_coordinator_propose_brief",
  "koko_coordinator_propose_settings",
]);
// App calls and approvals wait on the daemon's response or cancellation. Do not
// mirror its deadlines in RPC UI options: pause/hold and approval time are owned
// by Koko, and a harness timer can otherwise discard a still-live card.
function configuredToolSet(environmentName) {
  if (process.env[environmentName] === undefined) return new Set();
  try {
    const value = JSON.parse(process.env[environmentName] || "");
    if (Array.isArray(value) && value.every((name) => typeof name === "string" && name.length > 0 && name.length <= 128)) {
      return new Set(value);
    }
  } catch {
    // Invalid policy input fails closed below.
  }
  return new Set();
}

function configuredAppTools(fallback) {
  if (process.env.KOKO_PI_APP_TOOLS === undefined) return fallback;
  try {
    const value = JSON.parse(process.env.KOKO_PI_APP_TOOLS || "");
    if (!Array.isArray(value)) return [];
    const names = new Set();
    return value.filter((tool) => {
      if (
        !tool ||
        typeof tool !== "object" ||
        typeof tool.name !== "string" ||
        !APP_TOOL_NAMES.has(tool.name) ||
        names.has(tool.name) ||
        typeof tool.description !== "string" ||
        !tool.parameters ||
        typeof tool.parameters !== "object" ||
        Array.isArray(tool.parameters)
      ) {
        return false;
      }
      names.add(tool.name);
      return true;
    });
  } catch {
    return [];
  }
}

function normalizeMode(value) {
  switch (String(value || "").trim().toLowerCase().replaceAll("-", "_")) {
    case "supervised":
      return "supervised";
    case "accept_edits":
      return "accept_edits";
    case "full_access":
      return "full_access";
    default:
      // Unknown or missing configuration must never widen permissions.
      return "supervised";
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function exactCallKey(toolName, input) {
  return JSON.stringify([toolName, canonicalize(input)]);
}

function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decode(value) {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

function requestId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function isAllowedWithoutPrompt(mode, toolName, appToolNames) {
  if (mode === "full_access") return true;
  if (appToolNames.has(toolName) || READ_ONLY_TOOLS.has(toolName)) return true;
  return mode === "accept_edits" && EDIT_TOOLS.has(toolName);
}

function humanSummary(toolName, input) {
  const detail =
    typeof input?.command === "string"
      ? input.command
      : typeof input?.path === "string"
        ? input.path
        : JSON.stringify(input);
  const clipped = String(detail || "").slice(0, 240);
  return clipped ? `${toolName}: ${clipped}` : toolName;
}

const emptyObject = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const optionalPath = {
  type: "object",
  properties: { path: { type: "string", minLength: 1 } },
  additionalProperties: false,
};

const appTools = [
  {
    name: "koko_thread_context",
    label: "Koko thread context",
    description: "Read the current Koko thread, project, and thread notes.",
    parameters: emptyObject,
  },
  {
    name: "koko_workspace_diff",
    label: "Koko workspace diff",
    description: "Read the bounded diff for the current Koko thread or one of its turns.",
    parameters: {
      type: "object",
      properties: {
        turn_id: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
        include_patch: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "koko_read_file",
    label: "Koko read file",
    description: "Read a bounded file inside the current Koko workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        max_bytes: { type: "integer", minimum: 1, maximum: 131072 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "koko_list_files",
    label: "Koko list files",
    description: "List one directory level inside the current Koko workspace.",
    parameters: optionalPath,
  },
  {
    name: "koko_runtime_tasks",
    label: "Koko runtime tasks",
    description: "List runtime tasks owned by the current Koko thread.",
    parameters: emptyObject,
  },
  {
    name: "koko_list_terminals",
    label: "Koko list terminals",
    description: "List terminals owned by the current Koko thread.",
    parameters: emptyObject,
  },
  {
    name: "koko_read_terminal",
    label: "Koko read terminal",
    description: "Read bounded scrollback from a terminal owned by the current Koko thread.",
    parameters: {
      type: "object",
      properties: {
        terminal_id: { type: "string", minLength: 1 },
        max_bytes: { type: "integer", minimum: 1, maximum: 65536 },
      },
      required: ["terminal_id"],
      additionalProperties: false,
    },
  },
];

// Computer results carry text and screenshots as ready-made content blocks.
function resultContent(data) {
  const blocks = data && typeof data === "object" && !Array.isArray(data) ? data[CONTENT_KEY] : undefined;
  if (!Array.isArray(blocks)) return [{ type: "text", text: JSON.stringify(data ?? null, null, 2) }];
  const content = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
    else if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  return content.length ? content : [{ type: "text", text: "" }];
}

async function executeAppTool(name, toolCallId, args, signal, ctx) {
  if (signal?.aborted) throw new Error("Koko app tool was cancelled.");
  if (ctx.mode !== "rpc" || !ctx.hasUI) {
    throw new Error("Koko app tools require a Koko RPC session.");
  }

  const id = requestId();
  const encodedArguments = JSON.stringify(args);
  if (Buffer.byteLength(encodedArguments, "utf8") > MAX_APP_ARGUMENT_BYTES) {
    throw new Error("Koko app tool arguments are too large.");
  }
  const title =
    APP_TOOL_PREFIX +
    encode({
      version: PROTOCOL_VERSION,
      id,
      name,
      arguments: args,
      toolCallId,
    });

  const encodedResult = await ctx.ui.input(title, "Koko app tool bridge", { signal });
  if (encodedResult === undefined) {
    throw new Error(signal?.aborted ? "Koko app tool was cancelled." : "Koko app tool timed out.");
  }

  try {
    const result = decode(encodedResult);
    if (!result || result.version !== PROTOCOL_VERSION || typeof result.success !== "boolean") {
      throw new Error("Koko returned an invalid app tool response.");
    }
    if (!result.success) {
      throw new Error(typeof result.error === "string" && result.error ? result.error : "Koko app tool failed.");
    }
    return {
      content: resultContent(result.data),
      details: { requestId: id, source: "koko" },
    };
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error("Koko returned an invalid app tool response.");
  }
}

// Koko puts every selected skill in front of the message ("/skill:a /skill:b text").
// Pi expands only the first one, so the others would reach the model as bare text.
const SKILL_TOKEN = /^\/skill:(\S+)(?:[ \t]+|$)/;

function stripFrontmatter(content) {
  const text = content.replace(/\r\n?/g, "\n");
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  return end === -1 ? text : text.slice(end + 4);
}

// Returns the message Pi should expand, or undefined when nothing needs to change.
// The first skill stays a leading command for Pi's own loader; the others become the
// same <skill> blocks Pi writes, after the message.
async function inlineExtraSkills(text, listCommands, notify) {
  const names = [];
  let rest = text;
  for (let match = SKILL_TOKEN.exec(rest); match; match = SKILL_TOKEN.exec(rest)) {
    names.push(match[1]);
    rest = rest.slice(match[0].length);
  }
  if (names.length < 2) return undefined;
  let commands = [];
  try {
    commands = listCommands() || [];
  } catch {
    return undefined;
  }
  const skills = new Map();
  for (const command of commands) {
    if (command?.source === "skill" && typeof command.name === "string" && typeof command.sourceInfo?.path === "string") {
      skills.set(command.name.replace(/^skill:/, ""), command.sourceInfo.path);
    }
  }
  const blocks = [];
  const unresolved = [];
  const seen = new Set([names[0]]);
  for (const name of names.slice(1)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const path = skills.get(name);
    if (!path) {
      unresolved.push(`/skill:${name}`);
      continue;
    }
    try {
      const body = stripFrontmatter(await readFile(path, "utf8")).trim();
      blocks.push(`<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body}\n</skill>`);
    } catch {
      unresolved.push(`/skill:${name}`);
      // No path here: the notice reaches every client of the thread.
      notify?.(`Pi could not read the skill ${name}. Check that the skill's file still exists.`);
    }
  }
  if (blocks.length === 0 && unresolved.length === names.length - 1) return undefined;
  const message = [...unresolved, rest].join(" ").trim();
  return `/skill:${names[0]} ${[message, ...blocks].filter(Boolean).join("\n\n")}`;
}

// Whether the user already said no to this folder, or to a folder above it. Pi keeps
// the answer in `trust.json` in its agent directory, nearest folder first, `false` for
// "do not trust". A folder nobody has decided about is the one worth a notice.
export function projectTrustDeclined(cwd) {
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR ? resolve(process.env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[\\/])/, homedir())) : join(homedir(), ".pi", "agent");
    const data = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8").replace(/^\uFEFF/, ""));
    if (typeof data !== "object" || data === null) return false;
    const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    let directory = realpathSync(resolve(cwd));
    for (;;) {
      for (const [key, value] of Object.entries(data)) {
        if ((value === true || value === false) && same(key, directory)) return value === false;
      }
      const parent = dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  } catch {
    return false;
  }
}

export default function kokoExtension(pi) {
  let mode = normalizeMode(process.env.KOKO_PI_PERMISSION_MODE);
  let modeRevision = 0;
  const exactCallGrants = new Set();
  const configuredTools = configuredAppTools(appTools);
  const appToolNames = new Set(configuredTools.map((tool) => tool.name));
  const deniedTools = configuredToolSet("KOKO_PI_DENIED_TOOLS");
  const allowedMcpServers = configuredToolSet("KOKO_PI_ALLOWED_MCP_SERVERS");
  const coordinatorOnly = process.env.KOKO_PI_COORDINATOR_ONLY === "1";
  const leadReadOnlyBuiltins = process.env.KOKO_PI_READ_ONLY_BUILTINS === "1";
  const coordinatorInstructions = process.env.KOKO_PI_SYSTEM_PROMPT || "";
  // A guide-only session (no coordinator role) adds the text to the system
  // prompt each turn and skips the persisted bootstrap message, which would
  // only repeat the same text in the conversation.
  const bootstrapEnabled = process.env.KOKO_PI_NO_BOOTSTRAP !== "1";
  let coordinatorBootstrapPending = bootstrapEnabled && coordinatorInstructions.length > 0;

  function restoreCoordinatorBootstrap(ctx) {
    if (!coordinatorInstructions || !bootstrapEnabled) {
      coordinatorBootstrapPending = false;
      return;
    }
    const branch = ctx.sessionManager?.getBranch?.() || [];
    coordinatorBootstrapPending = !branch.some(
      (entry) =>
        entry?.type === "custom_message" &&
        entry.customType === COORDINATOR_BOOTSTRAP_TYPE &&
        entry.content === coordinatorInstructions,
    );
  }

  pi.on("session_start", async (_event, ctx) => restoreCoordinatorBootstrap(ctx));
  pi.on("session_tree", async (_event, ctx) => restoreCoordinatorBootstrap(ctx));

  // RPC mode has no trust prompt, so Pi skips an untrusted folder's settings, extensions,
  // skills and prompts without a word. Say so once per session.
  let projectTrustChecked = false;
  pi.on("before_agent_start", async (event, ctx) => {
    if (!projectTrustChecked) {
      projectTrustChecked = true;
      if (
        typeof ctx?.isProjectTrusted === "function" &&
        !ctx.isProjectTrusted() &&
        !process.argv.some((arg) => arg === "--no-approve" || arg === "-na") &&
        !(typeof ctx.cwd === "string" && projectTrustDeclined(ctx.cwd))
      ) {
        ctx.ui?.notify?.(
          "Pi skipped this folder's settings, extensions, skills and prompts because the folder isn't trusted. Run pi in the folder once and trust it, then start a new thread.",
          "warning",
        );
      }
    }
    if (!coordinatorInstructions) return;
    // Pi rebuilds its base system prompt for each user turn. Keep our role
    // byte-identical on every turn; only the durable history marker is once.
    const systemPrompt = `${event.systemPrompt || ""}\n\n${coordinatorInstructions}`;
    if (!coordinatorBootstrapPending) return { systemPrompt };
    coordinatorBootstrapPending = false;
    return {
      message: {
        customType: COORDINATOR_BOOTSTRAP_TYPE,
        content: coordinatorInstructions,
        display: false,
      },
      systemPrompt,
    };
  });

  pi.on("input", async (event, ctx) => {
    if (typeof event?.text !== "string" || !event.text.startsWith("/skill:")) return;
    const text = await inlineExtraSkills(event.text, () => pi.getCommands?.(), (message) => ctx?.ui?.notify?.(message, "error"));
    if (text === undefined) return;
    return { action: "transform", text, images: event.images };
  });

  pi.registerCommand(COMMAND_SENTINEL, {
    description: `Koko extension protocol ${PROTOCOL_VERSION}`,
    handler: async () => {},
  });

  pi.registerCommand(MODE_COMMAND, {
    description: "Set Koko's internal Pi permission mode.",
    handler: async (args) => {
      const normalized = String(args || "").trim().toLowerCase().replaceAll("-", "_");
      if (!["supervised", "accept_edits", "full_access"].includes(normalized)) {
        throw new Error("Expected supervised, accept_edits, or full_access");
      }
      mode = normalized;
      modeRevision += 1;
      exactCallGrants.clear();
    },
  });

  for (const tool of configuredTools) {
    pi.registerTool({
      ...tool,
      label: tool.label || tool.name,
      executionMode: "parallel",
      // OMP 18.3 mounts extension tools under xd:// by default; keep ours top-level.
      loadMode: "essential",
      async execute(toolCallId, args, signal, _onUpdate, ctx) {
        return executeAppTool(tool.name, toolCallId, args, signal, ctx);
      },
    });
  }

  pi.on("tool_call", async (event, ctx) => {
    try {
      const toolName = String(event.toolName || "");
      const input = event.input && typeof event.input === "object" ? event.input : {};
      if (deniedTools.has(toolName)) {
        return { block: true, reason: `Koko coordinator policy denied ${toolName}.` };
      }
      // Resolve provenance from the harness registry, never a model-supplied name prefix.
      const toolInfo = coordinatorOnly && allowedMcpServers.size ? pi.getAllTools?.().find((tool) => tool.name === toolName) : undefined;
      const allowedMcp = toolInfo?.sourceInfo?.source === "mcp" && allowedMcpServers.has(toolInfo.mcpServerName);
      if (coordinatorOnly && !allowedMcp && !appToolNames.has(toolName) && !(leadReadOnlyBuiltins && LEAD_READ_ONLY_TOOLS.has(toolName))) {
        return { block: true, reason: "Koko coordinator policy permits only Koko tools and read-only file tools." };
      }
      if (isAllowedWithoutPrompt(mode, toolName, appToolNames)) return;

      const serializedInput = JSON.stringify(input);
      if (
        !toolName ||
        toolName.length > 128 ||
        typeof event.toolCallId !== "string" ||
        !event.toolCallId ||
        event.toolCallId.length > 128 ||
        Buffer.byteLength(serializedInput, "utf8") > MAX_PERMISSION_INPUT_BYTES
      ) {
        return { block: true, reason: "Koko could not safely encode this permission request." };
      }

      const callKey = exactCallKey(toolName, input);
      if (exactCallGrants.has(callKey)) return;
      if (ctx.mode !== "rpc" || !ctx.hasUI) {
        return { block: true, reason: "Koko approval is unavailable." };
      }

      const id = requestId();
      const approvalRevision = modeRevision;
      const title =
        PERMISSION_PREFIX +
        encode({
          version: PROTOCOL_VERSION,
          requestId: id,
          toolCallId: event.toolCallId,
          toolName,
          input,
        });
      const choice = await ctx.ui.select(title, [ALLOW_ONCE, ALLOW_ALWAYS, DENY], {
        signal: ctx.signal,
      });

      if (approvalRevision !== modeRevision) {
        return { block: true, reason: "Koko permission mode changed while approval was pending." };
      }

      if (choice === ALLOW_ALWAYS) {
        if (exactCallGrants.size >= MAX_EXACT_CALL_GRANTS) {
          const oldest = exactCallGrants.values().next().value;
          if (oldest !== undefined) exactCallGrants.delete(oldest);
        }
        exactCallGrants.add(callKey);
        return;
      }
      if (choice === ALLOW_ONCE) return;
      return { block: true, reason: `Koko denied ${humanSummary(toolName, input)}.` };
    } catch {
      return { block: true, reason: "Koko could not complete the permission check." };
    }
  });

  pi.on("session_shutdown", () => {
    exactCallGrants.clear();
    coordinatorBootstrapPending = false;
  });
}
