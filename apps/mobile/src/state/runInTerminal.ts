// Run a shell code block in the thread's terminal (#254). The block's exact text goes to a terminal of
// the thread on the thread's own machine: an existing terminal is reused, else a fresh one opens in the
// thread's working directory. The terminal screen comes forward so the command and its output are visible.
// Nothing runs without the tap that calls this.
import { router } from "expo-router";
import { terminalInputText } from "../../../../packages/koko-client/src/shellCode";
import { ownerClient } from "./machineRequests";
import { rpc, threadConnection, threadMachine } from "./runtime";

function base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

/** The away sentence for a thread whose machine cannot be reached, or null when it can. */
export function awaySentence(threadId: string): string | null {
  const connection = threadConnection(threadId);
  if (connection.open) return null;
  return `${connection.remote ? connection.name : "Your computer"} is offline. Try again when it reconnects.`;
}

/** Wait for a fresh shell's output to settle (350 ms quiet, 3 s at most): input typed earlier would echo twice. */
function awaitPrompt(threadId: string, terminalId: string): Promise<void> {
  const client = ownerClient({ threadId });
  if (!client) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      off();
      clearTimeout(quiet);
      clearTimeout(cap);
      resolve();
    };
    const off = client.onNotification("terminal.output", (raw) => {
      if ((raw as { terminal_id?: string })?.terminal_id !== terminalId) return;
      clearTimeout(quiet);
      quiet = setTimeout(finish, 350);
    });
    const cap = setTimeout(finish, 3000);
  });
}

/**
 * Send `text` (the fence body, byte-identical, plus a trailing newline when missing) to the thread's
 * terminal and open that terminal. Throws when the thread's machine is away; the caller names it.
 */
export async function runInTerminal(threadId: string, text: string): Promise<string> {
  const away = awaySentence(threadId);
  if (away) throw new Error(away);
  const machineId = threadMachine(threadId);
  const { terminals } = await rpc("terminals.list", { thread_id: threadId }, machineId);
  const reuse = terminals.find((t) => t.alive);
  let terminalId: string;
  let fresh = false;
  if (reuse) {
    terminalId = reuse.id;
  } else {
    const created = await rpc(
      "terminals.create",
      { thread_id: threadId, cols: 48, rows: 24 },
      machineId,
    );
    terminalId = created.id;
    fresh = true;
  }
  router.push({
    pathname: "/workspace",
    params: { threadId, tab: "Terminal", terminalId },
  });
  if (fresh) await awaitPrompt(threadId, terminalId);
  const client = ownerClient({ threadId });
  if (!client) throw new Error(awaySentence(threadId) ?? "Connect to your computer to continue.");
  await client.call("terminals.input", {
    terminal_id: terminalId,
    data: base64(terminalInputText(text)),
  });
  return terminalId;
}
