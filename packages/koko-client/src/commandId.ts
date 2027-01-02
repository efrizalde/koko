// Command ids for mutating requests: the client mints one per logical
// call and resends it unchanged when the reply is lost, and the daemon runs
// it at most once, replaying the original outcome. The lists mirror
// READ_METHODS and NON_LEDGERED_METHODS in crates/koko-protocol/src/rpc.rs;
// a test keeps them equal. A method in neither list is mutating, so a new
// method gets exactly-once by default.

/** Methods that only read: no command id, a resend reads fresh state. */
export const READ_METHODS: readonly string[] = [
  "access.exposure.get", "access.pairing.status", "access.tokens.list", "accounts.offers",
  "acp.agents.list", "acp.registry.icons", "acp.registry.list", "approvals.list",
  "browser.frame", "browser.status",
  "clipboard.get", "clipboard.status", "computer.frame", "computer.notes.list",
  "computer.status", "coordinator.get", "cursor.status", "daemon.activity",
  "daemon.info", "daemon_update.check", "daemon_update.status", "diagnostics.unrecognized",
  "events.range", "files.list", "files.read", "files.search",
  "git.branches", "git.log", "git.stash_list", "git.status",
  "github.actions.log", "github.actions.run", "github.actions.runs", "github.actions.workflow",
  "github.actions.workflows", "github.issue.detail", "github.issue.list", "github.pr.detail",
  "github.pr.guide.get", "github.pr.list", "github.pr.page", "github.starred",
  "harness_updates.list",
  "helper_models.health", "integrations.list", "login.broker.status", "machines.info",
  "machines.load", "mcp_gateway.found", "mcp_gateway.get", "network.cached_lists",
  "network.doctor", "network.routes", "network.status", "notes.get",
  "notes.list", "notes.search", "notes.tidy_offer", "outbox.list",
  "picker.refusals", "plugins.inventory", "plugins.network_view", "ports.list",
  "previews.probe", "previews.servers.list", "projects.browse", "projects.list",
  "projects.map", "projects.members.status", "projects.provision_plan", "projects.roots.preview",
  "projects.scan_repos", "providers.accounts.catalog", "providers.accounts.list", "providers.accounts.login.get",
  "providers.accounts.usage", "providers.list", "queue.list", "requests.progress",
  "schedules.get", "schedules.list", "schedules.preview", "screen.frame", "screen.status", "sessions.import_get",
  "sessions.list", "sessions.scan_get", "settings.get", "settings.network_view",
  "skills.inventory", "skills.list", "skills.network_view", "skills.read",
  "spaces.list", "storage.stats", "subagents.messages", "tasks.items.get",
  "tasks.items.list", "tasks.list", "terminals.list", "threads.artifacts.list",
  "threads.artifacts.preview", "threads.artifacts.read", "threads.checkpoints", "threads.diff",
  "threads.files.read", "threads.files.resolve", "threads.find", "threads.get",
  "threads.list", "threads.mcp_apps.context", "threads.mcp_apps.frame", "threads.mcp_apps.read",
  "threads.messages.list", "threads.notes.get", "threads.pdfs.get", "threads.read", "threads.recap.get",
  "threads.search", "threads.target.get", "threads.tool_output", "threads.unread.list",
  "threads.videos.get", "threads.visuals.frame", "threads.visuals.preview", "threads.visuals.read",
  "threads.visuals.snapshot", "threads.worktree.inspect", "threads.worktree.merge_preview", "usage.limits", "usage.quota_sources.get",
  "usage.summary",
];

/** Mutating methods the ledger does not cover: session-local state whose
 * replay would be stale, and step-up confirmation. */
export const NON_LEDGERED_METHODS: readonly string[] = [
  "access.step_up.confirm", "access.step_up.request", "app_updater.attach", "app_updater.report",
  "browser.command", "browser.input", "clipboard.set", "daemon.drain", "daemon.drain_cancel", "daemon.shutdown",
  "daemon_update.run", "events.subscribe", "events.unsubscribe", "git.push_cancel", "network.relay_page.close",
  "ports.forward", "ports.keep", "ports.stop", "previews.close",
  "previews.open", "previews.server.open", "screen.answer", "screen.clipboard", "screen.grant", "screen.input",
  "screen.start", "screen.stop", "terminals.activity.set", "terminals.input",
  "terminals.resize", "terminals.subscribe", "terminals.unsubscribe", "terminals.visibility",
];

/** Whether a call should carry a command id. Machine-to-machine `peer.*`
 * calls carry their own operation ids. */
export function isMutatingMethod(method: string): boolean {
  return !method.startsWith("peer.") && !READ_METHODS.includes(method) && !NON_LEDGERED_METHODS.includes(method);
}

/** A fresh command id for one logical mutating call. */
export function mintCommandId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") return cryptoObject.randomUUID();
  // Older runtimes without randomUUID: 128 random bits in UUID shape.
  const bytes = new Uint8Array(16);
  cryptoObject.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
