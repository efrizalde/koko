// Your MCP servers on the phone (#442, first slice): the pure wording and
// ordering for the gateway servers set up on the chosen machine. The phone
// lists them, turns them on or off, and checks one. Adding, editing, and
// secrets stay on that machine, so nothing credential-bearing is ever shown
// here: a web address is its host only, a command is its name only, never
// its arguments or environment.
import type { McpGatewayServer, McpGatewayServerView } from "../../../../../packages/koko-client/src/types";

function needsAttention(view: McpGatewayServerView): boolean {
  return (
    view.status.state === "needs_sign_in" ||
    view.status.state === "failed" ||
    !!view.status.missing_secrets?.length ||
    !!view.status.missing_variables?.length
  );
}

/** Servers that need the person first, then by name. Same order as desktop Tools. */
export function mcpServerOrder(views: readonly McpGatewayServerView[]): McpGatewayServerView[] {
  const rank = (view: McpGatewayServerView) =>
    needsAttention(view) && view.status.state !== "failed" ? 0 : view.status.state === "failed" ? 1 : 2;
  return [...views].sort((a, b) => rank(a) - rank(b) || a.server.name.localeCompare(b.server.name));
}

/** How the server runs, safe to show: the host of its address, or the command name. */
export function mcpTransportLabel(server: McpGatewayServer): string {
  const transport = server.transport;
  if (transport.kind === "http") {
    try {
      return new URL(transport.url).host || "Web address";
    } catch {
      return "Web address";
    }
  }
  const name = transport.command.split(/[\\/]/).filter(Boolean).pop();
  return name ? `Runs ${name}` : "Runs a command";
}

/** A server's state in a few words, with the fix named where the phone cannot do it. */
export function mcpStatusLine(view: McpGatewayServerView, gatewayOn: boolean, machineName: string): string {
  const { status, server } = view;
  const missing = status.missing_secrets ?? [];
  const variables = status.missing_variables ?? [];
  if (missing.length && variables.length)
    return `Needs secret ${missing.join(", ")} and environment variable ${variables.join(", ")}. Add them on ${machineName}.`;
  if (missing.length) return `Needs ${missing.join(", ")}. Add it on ${machineName}.`;
  if (variables.length)
    return `Needs environment variable${variables.length > 1 ? "s" : ""} ${variables.join(", ")}. Set ${variables.length > 1 ? "them" : "it"} on ${machineName}.`;
  if (!gatewayOn) return "Off while MCP servers are off.";
  if (server.enabled === false) return "Turned off.";
  switch (status.state) {
    case "connected": {
      const tools = status.tools?.length ?? 0;
      const left = status.omitted_tools?.length ?? 0;
      const line = `Running, ${tools} ${tools === 1 ? "tool" : "tools"}`;
      return left ? `${line}. ${left} left out of agents' lists.` : `${line}.`;
    }
    case "needs_sign_in":
      return status.problem?.trim() || `The server refused the sign-in. Fix it on ${machineName}.`;
    case "failed":
      return status.problem?.trim() || "It did not start. Check the connection to try again.";
    case "off":
      return "Turned off.";
    case "not_running":
      return status.stopped_idle
        ? "Stopped because no thread used it for a while. It starts again when a thread needs it."
        : "Starts when a thread that may use it begins a turn.";
    default:
      // "unknown" is the state before a server is ever checked, and a newer
      // machine can report a state this build has no word for. Neither means
      // configured and waiting, so say only what is known.
      return "Status unknown. Check the connection to see where it stands.";
  }
}

/**
 * Checking starts the server, so only an on server under an on gateway can
 * be checked, and only once nothing it needs is missing. A missing secret
 * or environment variable is added on the machine first, as the status
 * line says; checking before that can only fail the same way.
 */
export function mcpCanCheck(view: McpGatewayServerView, gatewayOn: boolean): boolean {
  return (
    gatewayOn &&
    view.server.enabled !== false &&
    !view.status.missing_secrets?.length &&
    !view.status.missing_variables?.length
  );
}
