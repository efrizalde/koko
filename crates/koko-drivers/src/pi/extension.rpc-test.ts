// Manual real-Pi RPC fixture. Load this file instead of extension.ts, invoke
// /koko-test-app-tool or /koko-test-permission, and answer the emitted
// extension_ui_request. It wraps the real Pi ExtensionAPI while capturing the
// Koko definitions needed to invoke them without an LLM request.

import loadKoko from "./extension.ts";

const RESULT_PREFIX = "koko_rpc_test_result:";

function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export default function kokoRpcTest(pi) {
  const tools = new Map();
  let toolCallHandler;
  const wrapped = new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool) => {
          tools.set(tool.name, tool);
          return target.registerTool(tool);
        };
      }
      if (property === "on") {
        return (event, handler) => {
          if (event === "tool_call") toolCallHandler = handler;
          return target.on(event, handler);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  loadKoko(wrapped);

  pi.registerCommand("koko-test-app-tool", {
    description: "Exercise Koko's app tool bridge without calling a model.",
    handler: async (_args, ctx) => {
      try {
        const result = await tools
          .get("koko_thread_context")
          .execute("rpc-test-app", {}, ctx.signal, undefined, ctx);
        ctx.ui.notify(`${RESULT_PREFIX}${encode({ kind: "app", ok: true, result })}`, "info");
      } catch (error) {
        ctx.ui.notify(
          `${RESULT_PREFIX}${encode({ kind: "app", ok: false, error: error instanceof Error ? error.message : String(error) })}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("koko-test-permission", {
    description: "Exercise Koko's permission bridge without calling a model.",
    handler: async (_args, ctx) => {
      try {
        const result = await toolCallHandler(
          { type: "tool_call", toolCallId: "rpc-test-permission", toolName: "bash", input: { command: "pwd" } },
          ctx,
        );
        ctx.ui.notify(`${RESULT_PREFIX}${encode({ kind: "permission", ok: true, result: result ?? null })}`, "info");
      } catch (error) {
        ctx.ui.notify(
          `${RESULT_PREFIX}${encode({ kind: "permission", ok: false, error: error instanceof Error ? error.message : String(error) })}`,
          "error",
        );
      }
    },
  });
}
