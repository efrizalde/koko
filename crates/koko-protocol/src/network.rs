//! Machine network types: membership operations, machines, routes, the status
//! Settings → Machines reads, and the daemon-to-daemon `peer.*` payloads.
//!
//! The methods that use them are in `methods.rs`. Only M1 types live here;
//! the outbox, remote delegation, forwarded tools and the rest arrive with
//! their milestones.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::model::{PermissionMode, ProviderKind, ThreadId};

/// Version of the daemon-to-daemon protocol, echoed as `DaemonInfo.network_protocol`.
pub const NETWORK_PROTOCOL: u32 = 1;

/// Version written into every membership operation body (`body.v`).
pub const OP_VERSION: u32 = 1;

/// Domain separator signed in front of an operation body.
pub const OP_SIGNATURE_DOMAIN: &str = "koko-network-op-v1\0";

/// Domain separator signed in front of a well-known proof.
pub const WELL_KNOWN_PROOF_DOMAIN: &str = "koko-wk-v1\0";

/// Feature names a daemon lists in `DaemonInfo.features` and `peer.presence`.
pub mod features {
    pub const PREFERENCES_SYNC_V1: &str = "preferences.sync.v1";
    /// Mutating requests may carry a `command_id` the daemon runs at most
    /// once per caller, replaying the original outcome on a resend.
    pub const COMMAND_ID_V1: &str = "commands.idempotency.v1";
    /// `peer.groups.sync` and `peer.groups.bundle`: group projects keep the same member repositories on every machine,
    /// copied from another machine when this one can't clone them.
    pub const GROUPS_SYNC_V1: &str = "groups.sync.v1";
    pub const OFFLINE_LISTS_V1: &str = "network.offline_lists.v1";
    pub const SPACES_SYNC_V1: &str = "spaces.sync.v1";
    pub const NETWORK_V1: &str = "network.v1";
    pub const RELAY_V1: &str = "relay.v1";
    pub const DELEGATE_REMOTE_V1: &str = "delegate.remote.v1";
    pub const TOOLS_FORWARD_V1: &str = "tools.forward.v1";
    pub const FORK_V1: &str = "fork.v1";
    pub const MOVE_V1: &str = "move.v1";
    pub const FILES_PUSH_V1: &str = "files.push.v1";
    /// `peer.assets.*`: this machine stages a queued send's attachments under their asset ids before the
    /// send is delivered. A target that does not list it gets the message without those attachments,
    /// named in the delivery outcome, instead of the send failing.
    pub const ASSETS_PUSH_V1: &str = "assets.push.v1";
    pub const CLIPBOARD_V1: &str = "clipboard.v1";
    pub const PORTS_DIRECT_V1: &str = "ports.direct.v1";
    pub const PORTS_V1: &str = "ports.v1";
    /// The direct port transport's second handshake: an authorized socket waits for a mode byte, so a forward keeps
    /// sockets ready before the browser asks (pre-warmed), and one socket can carry an HTTP/2 connection that the
    /// target spreads over pooled HTTP/1.1 connections to its dev server (the Fast mode of a preview).
    pub const PORTS_DIRECT_V2: &str = "ports.direct.v2";
    /// A forward's HTTP/2 connection (mode `H`) also takes one batched revalidation request: the viewing machine
    /// sends the validators of the responses it keeps, this machine checks each against its dev server over
    /// loopback, and only changed bodies come back (ADE-126).
    pub const PORTS_CACHE_V1: &str = "ports.cache.v1";
    /// Port routes through another member (ADE-126): `peer.ports.hop` (this machine relays a member's forward
    /// connections to a third machine), `peer.ports.via` (this machine accepts a forward's connections relayed by
    /// a named member), and a timed throughput probe (mode `P`) on ready sockets.
    pub const PORTS_ROUTE_V1: &str = "ports.route.v1";
    /// Relay and port stream data travels as binary WebSocket frames, without base64 or JSON, and a stream's
    /// credit window is [`crate::RELAY_WINDOW_V2`] instead of 256 KiB.
    pub const RELAY_FRAMES_V2: &str = "relay.frames.v2";
    pub const SETTINGS_FANOUT_V1: &str = "settings.fanout.v1";
    pub const NOTES_FEDERATED_V1: &str = "notes.federated.v1";
    pub const SECRETS_STORE_V1: &str = "secrets.store.v1";
    pub const LOGIN_BROKER_V1: &str = "login.broker.v1";
    /// `peer.update.start`: another member can ask this machine to update itself.
    pub const UPDATE_PROGRESS_V1: &str = "update.progress.v1";
    pub const UPDATE_V1: &str = "update.v1";
    /// A daemon the desktop app manages answers `peer.update.start` by updating the app: through an open window,
    /// or by itself while the app is closed (ADE-125). Older versions answer "Updates with the app" instead.
    pub const APP_UPDATE_V1: &str = "update.app.v1";
    /// `peer.harness_updates.run`: another member can ask this machine to update its harnesses.
    pub const HARNESS_UPDATE_V1: &str = "harness.update.v1";
    /// This machine reads the `muse` harness kind ([`crate::ProviderKind::older_peers_read`]).
    pub const MUSE_V1: &str = "muse.v1";
    /// A group project's thread (several repositories) can be forked, moved or delegated to this machine:
    /// `group` in `peer.fork`, `peer.move.prepare` and `peer.delegate`, `group_repos` in `peer.git.import`.
    pub const GROUP_V1: &str = "group.v1";
    /// `peer.provision.*`: a project can be added to this machine from another one (clone or bundle, env files).
    pub const PROVISION_V1: &str = "provision.v1";
    /// `peer.skills.*` and the `skill` destination of `peer.files.*`: this machine lists its user skills
    /// and takes skill copies.
    pub const PLUGINS_SYNC_V1: &str = "plugins.sync.v1";
    pub const SKILLS_SYNC_V1: &str = "skills.sync.v1";
    /// `network.relay_page.open`: this machine, as a relay member, serves ticket pages of another machine to a web
    /// view that cannot send `X-Koko-Relay-Auth`, under `/relay/{machine_id}/page/{ticket}/…`.
    pub const RELAY_PAGE_V1: &str = "relay.page.v1";
    /// This machine's `koko_computer_*` tools are set up and ready, so another machine's agents may
    /// pass `machine` to use apps here. Listed in presence only while that is true, so it is not part
    /// of [`ALL`].
    pub const COMPUTER_USE_V1: &str = "computer.use.v1";
    /// The same for its `koko_browser_*` tools.
    pub const BROWSER_USE_V1: &str = "browser.use.v1";
    /// A machine that asks for a session after it was removed is answered with the signed operations that
    /// removed it (a 403 with a `RemovalNotice` body), so one that was offline at its removal learns of it.
    /// A session request lists it in its `features` to ask for that answer.
    pub const REMOVAL_PROOF_V1: &str = "removal.proof.v1";
    /// Antigravity takes named accounts, each with a profile of its own (`AccountLoginStartParams.named`).
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const ANTIGRAVITY_ACCOUNTS_V1: &str = "antigravity.accounts.v1";
    /// `threads.session.clear` (`/clear`) and the `session_cleared` / `turn_settings_changed` events.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const SESSION_CLEAR_V1: &str = "session.clear.v1";
    /// `threads.aside` (`/btw`): a side question answered from the thread's transcript by a helper
    /// model while the agent keeps working. A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const THREAD_ASIDE_V1: &str = "thread.aside.v1";
    pub const THREAD_SUGGEST_REPLIES_V1: &str = "thread.suggest_replies.v1";
    /// `threads.goal.*` and the `thread_goal_updated` event (#114): a
    /// persistent per-thread goal the daemon supplies on every turn.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const THREAD_GOAL_V1: &str = "thread.goal.v1";
    /// `screen.*`: this computer answers whether its screen can be seen and used from a paired device.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const SCREEN_CONTROL_V1: &str = "screen.control.v1";
    /// `threads.swarm.get`: read-only live snapshot of an Antigravity `/swarm`
    /// board, roster, plan, and overview. A daemon feature, not a network one.
    pub const THREAD_SWARM_V1: &str = "threads.swarm.v1";
    /// `threads.pal.*`, `ThreadsSendParams.pal_mentions`, and the
    /// `pal_mention_sent` / `pal_consultation_*` events: tag Pals in regular
    /// threads for inline consultations. A daemon feature, not a network one,
    /// so it is not part of [`ALL`].
    pub const THREAD_PAL_MENTIONS_V1: &str = "threads.pal_mentions.v1";
    /// `queue.edit_lock` / `queue.edit_unlock`: an edit session holds a
    /// queued follow-up against dispatch until its last holder releases.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const QUEUE_EDIT_LOCK_V1: &str = "queue.edit_lock.v1";
    /// `queue.resume` and `queue.list`'s `holds`: queued follow-ups pause
    /// after a stopped, failed, or usage-limited turn until resumed.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const QUEUE_HOLD_V1: &str = "queue.hold.v1";
    /// `queue.set_paused` and `QueuedMessage::paused`: one queued
    /// follow-up pauses on its own while later ones still send.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const QUEUE_PAUSE_V1: &str = "queue.pause.v1";
    /// `harness_updates.check` and `harness_updates.cancel`.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const HARNESS_UPDATE_CONTROL_V1: &str = "harness.update.control.v1";
    /// The daemon hands a Pal chat's queued message into the running turn
    /// itself, so clients offer no Steer for it.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const PAL_QUEUE_JOIN_V1: &str = "pals.queue.join.v1";
    /// `terminals.visibility`: per-connection visibility votes; the daemon
    /// pauses terminal polling only while every open connection is hidden.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const TERMINAL_VISIBILITY_V1: &str = "terminal.visibility.v1";
    /// Accounts across machines: `Settings.accounts_shared` is kept and synced, `AccountSummary` has
    /// `key` and `terminal`, a signed-out terminal login can be signed in, and `accounts.offers` answers.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const ACCOUNTS_SHARED_V1: &str = "accounts.shared.v1";
    /// `threads.account_wait.continue`: a thread waiting for its limit to reset can continue now.
    /// A daemon feature, not a network one, so it is not part of [`ALL`].
    pub const ACCOUNT_WAIT_CONTINUE_V1: &str = "account_wait.continue.v1";
    /// ACP agents: the `acp` harness (one account per agent) and the `acp.*` methods. A daemon
    /// feature in `daemon.info`, not a network one: only daemons that list it are sent anything
    /// naming `acp`, and clients install agents only on machines that list it.
    pub const ACP_AGENTS_V1: &str = "acp.agents.v1";
    /// `files.list` and `files.search` take `thread_id` and work in that thread's workspace (a worktree) rather than the
    /// project root. A daemon feature in `daemon.info`, not a network one, so it is not part of [`ALL`].
    pub const FILES_THREAD_ROOT_V1: &str = "files.thread_root.v1";
    /// `files.search_content`: literal content search over a project, streamed in capped batches.
    /// A daemon feature in `daemon.info`, not a network one, so it is not part of [`ALL`].
    pub const FILES_SEARCH_CONTENT_V1: &str = "files.search_content.v1";
    /// `projects.roots.preview` and `projects.roots.apply`: a project can hold additional folders
    /// anywhere on this machine (`Project.roots`, #997). Clients hide the Folders editor without it.
    pub const PROJECT_ROOTS_V1: &str = "projects.roots.v1";
    /// `projects.clone.*`: clone a repository by its address into a new project (#461). A daemon
    /// feature in `daemon.info`, not a network one. Clients hide the clone entry without it.
    pub const PROJECTS_CLONE_V1: &str = "projects.clone.v1";
    /// `files.list`, `files.search`, `files.read`, `files.write` and `terminals.create` take `root_id`,
    /// and `threads.files.read` opens files in a thread's additional folders (#997).
    pub const PROJECT_ROOTS_FILES_V1: &str = "projects.roots.files.v1";
    /// `git.status`, `git.commit`, `git.commit_draft`, `git.push`, `git.push_cancel`, `git.stage`, `git.unstage` and
    /// `git.discard` take `root_id`, and a worktree chat gets its own worktree of each read-write
    /// Git folder (#997).
    pub const PROJECT_ROOTS_GIT_V1: &str = "projects.roots.git.v1";
    /// `projects.roots.apply` honors a kept folder id with a new path as Locate: the same folder
    /// record points at the folder's new home (#997). Clients hide Locate without it, because an
    /// older daemon ignores the new path and keeps the missing one.
    pub const PROJECT_ROOTS_LOCATE_V1: &str = "projects.roots.locate.v1";
    /// `projects.roots.preview` and `projects.roots.apply` refuse a folder that is another
    /// project's main folder when that project already reaches this one through its own folders,
    /// so choosing an existing project never grants access through a cycle (#997). Clients hide
    /// the existing-project picker without it, because an older daemon would accept the cycle.
    pub const PROJECT_ROOTS_EXISTING_PROJECT_V1: &str = "projects.roots.existing_project.v1";
    /// `github.pr.create` takes `root_id`, so a pull request opens from one of a thread's
    /// additional Git folders (#997). Clients hide that action for a folder without it, because
    /// an older daemon ignores `root_id` there and would open the pull request from the main
    /// checkout instead.
    pub const PROJECT_ROOTS_PULL_REQUEST_V1: &str = "projects.roots.pull_request.v1";
    /// `git.branches`, `git.switch_branch` and the `git.stash_*` methods take `root_id`, so branch
    /// switching and stashes act on one of a thread's additional Git folders (#997). Clients hide
    /// those actions for a folder without it, because an older daemon ignores `root_id` there and
    /// would act on the main checkout instead.
    pub const PROJECT_ROOTS_GIT_ACTIONS_V1: &str = "projects.roots.git_actions.v1";
    /// `projects.locate_main`: a missing main folder can be pointed at its new home, keeping the
    /// project. Clients hide that Locate without it, because an older daemon has no such method.
    pub const PROJECT_ROOTS_LOCATE_MAIN_V1: &str = "projects.roots.locate_main.v1";
    /// `storage.worktrees` and `storage.worktrees.free`: Storage lists every managed worktree and frees the safe
    /// ones (#1071). Clients hide the section without it.
    pub const STORAGE_WORKTREES_V1: &str = "storage.worktrees.v1";
    /// `git.log` and the commit source of `threads.diff` take `root_id`, so commit history
    /// reads one of a thread's additional Git folders (#997). Clients hide the folder picker
    /// without it, because an older daemon ignores `root_id` there and would show the main
    /// checkout's history instead.
    pub const PROJECT_ROOTS_GIT_HISTORY_V1: &str = "projects.roots.git_history.v1";
    /// `terminals.activity.set`: a connection may turn `terminal.activity`
    /// reports off for itself (#655, Light background sync). A daemon feature
    /// in `daemon.info`, not a network one, so it is not part of [`ALL`].
    pub const TERMINALS_ACTIVITY_V1: &str = "terminals.activity.v1";
    /// `git.push_cancel` stops a running `git.push`, which then answers with
    /// `cancelled` set. Clients only offer Cancel to daemons listing it.
    pub const GIT_PUSH_CANCEL_V1: &str = "git.push_cancel.v1";
    /// `git.switch_branch` switches or creates a branch in a thread's checkout,
    /// refused while a thread is running in that checkout. Clients only offer
    /// switching to daemons listing it, so an older daemon never gets an
    /// unguarded switch.
    pub const GIT_SWITCH_BRANCH_V1: &str = "git.switch_branch.v1";
    /// `threads.worktree.merge_preview` and `threads.worktree.merge`:
    /// preview a worktree branch and fast-forward it into a local branch.
    /// Clients only offer the action to daemons listing it.
    pub const WORKTREE_MERGE_V1: &str = "threads.worktree.merge.v1";
    /// The peer side of accounts across machines: `peer.accounts.sync`.
    pub const ACCOUNTS_SYNC_V1: &str = "accounts.sync.v1";
    /// Understands the `accounts:write` scope: a device token minted for this machine may carry it.
    /// Older daemons can't parse a scope list that names it, so it is left out of theirs.
    pub const ACCOUNTS_WRITE_V1: &str = "accounts.write.v1";
    /// The lender is a deliberate choice: `login.broker.status` and `accounts.offers` carry `lender`
    /// (with `usable_for_new` and `reason`) and `lenders`, `login.broker.set` takes `via`, and a borrow
    /// that fails carries a `login_borrow` problem with a `sign_in_here` action.
    pub const LOGIN_BROKER_CHOICE_V1: &str = "login.broker.choice.v1";
    /// A lender per agent: `login.broker.set` takes `provider`, `login.broker.status` and `accounts.offers`
    /// carry `lenders_by_kind`, and `peer.login.release_all` takes `providers` (0.27.3).
    pub const LOGIN_BROKER_PER_KIND_V1: &str = "login.broker.per_kind.v1";
    /// Authorize-only sign-in for another machine: `providers.accounts.login.handoff` here and
    /// `peer.accounts.login.peek` / `peer.accounts.login.callback` on the machine being signed in.
    pub const ACCOUNTS_LOGIN_HANDOFF_V1: &str = "accounts.login.handoff.v1";
    /// The same for sign-in cards (`koko_request_login`): `requests.login.handoff` here and
    /// `peer.requests.login.peek` / `peer.requests.login.callback` on the machine being signed in, which
    /// also takes `requests.act` `callback` and reports `RequestProgress.callback`.
    pub const REQUESTS_LOGIN_HANDOFF_V1: &str = "requests.login.handoff.v1";
    /// Pages a command asked to open (`BrowserOpenRequested`): `browser.handoff` here and
    /// `peer.browser.peek` / `peer.browser.callback` on the machine the agent runs on, which also takes
    /// `threads.browser.resolve` and `threads.browser.callback`.
    pub const BROWSER_HANDOFF_V1: &str = "browser.handoff.v1";
    /// `peer.schedules.start` takes `ScheduleLaunch.fresh_session`: the run continues the kept thread in a new
    /// agent session. A schedule in that mode runs only on machines that list it.
    pub const SCHEDULES_FRESH_SESSION_V1: &str = "schedules.fresh_session.v1";
    /// `peer.schedules.start` takes `ScheduleLaunch.run_id`, and the machine reports how that run's turn ended with
    /// `peer.schedules.report`. A run on a machine that doesn't list it stays "started" on the home machine.
    pub const SCHEDULES_REPORT_V1: &str = "schedules.report.v1";
    /// `peer.schedules.start` takes `group`: a group project's run is matched to the target's copy of that group
    /// (its group sync lineage, else the same repositories). A group's schedule runs only on machines that list it.
    pub const SCHEDULES_GROUP_V1: &str = "schedules.group.v1";
    /// The machine keeps the schedules that run on it: `peer.schedules.adopt` stores one here (made for this machine
    /// on another, or moved here with `schedules.move`), and its timer fires here. A schedule for a machine that
    /// doesn't list it stays on the machine where it was made, which asks it to start each run.
    pub const SCHEDULES_HOME_V1: &str = "schedules.home.v1";
    /// As a schedule's home machine, it understands `ScheduleLaunchResult::Moved` and `::Moving`: when a run's
    /// kept thread moved (or is moving) on the machine that would run it, that machine starts nothing and says
    /// so, and the home machine pauses the schedule instead of letting a replacement thread take the runs. A
    /// home machine that doesn't list it gets the older behavior (a replacement thread on the runner).
    pub const SCHEDULES_MOVED_THREAD_V1: &str = "schedules.moved_thread.v1";
    /// `peer.schedules.sessions`: the home machine can ask this machine to stop, archive or delete the
    /// threads a schedule's runs started here, when the schedule is paused or deleted (#301). A machine
    /// without it keeps those threads; deleting with archive or delete then refuses on the home machine.
    pub const SCHEDULES_SESSIONS_V1: &str = "schedules.sessions.v1";
    /// The machine understands the `after_finish` schedule timing (#299), so a finish-relative schedule may
    /// be handed to it to keep. One that doesn't list it never receives such a schedule to keep; it can
    /// still start its runs when the home machine asks.
    pub const SCHEDULES_AFTER_FINISH_V1: &str = "schedules.after_finish.v1";
    /// `peer.schedules.start` takes `ScheduleLaunch.pre_run_check` and `.script` (#298) and can answer
    /// `CheckSkipped`, `ScriptSucceeded` or `ScriptFailed`. A schedule with either runs only on machines
    /// that list it, so an older machine never runs the prompt past its gate.
    pub const SCHEDULES_SCRIPT_V1: &str = "schedules.script.v1";
    /// `peer.schedules.start` takes `ScheduleLaunch.delivery` (`steer_or_start`, #531) and can answer
    /// `Started` with `queued`; as a home machine it understands a `peer.schedules.report` that only
    /// says the prompt was delivered or queued again. A steer-or-start schedule is kept only by a
    /// machine that lists it, and its runs steer only on machines that list it: an older machine
    /// queues, as it always did.
    pub const SCHEDULES_STEER_V1: &str = "schedules.steer.v1";
    /// `peer.schedules.start` takes `ScheduleLaunch.unattended` (#460): a timer-fired run whose permission
    /// request nobody answers is refused and stopped there, and the block is reported home in the run's
    /// failure. A machine without it never receives the flag and keeps waiting as before.
    pub const SCHEDULES_PERMISSION_BLOCK_V1: &str = "schedules.permission_block.v1";
    /// The machine takes Pals moved from another member (`peer.pals.adopt`, #248).
    pub const PALS_TRANSFER_V1: &str = "pals.transfer.v1";
    /// The receiving machine imports heartbeat settings, ideas and HEARTBEAT.md before enabling routines.
    pub const PALS_TRANSFER_HEARTBEAT_V1: &str = "pals.transfer.heartbeat.v1";
    /// `peer.schedules.list`: another member can read the schedules this machine keeps, for its agent's
    /// read-only list. A machine without it is named as unavailable in that list, never left out silently.
    pub const SCHEDULES_LIST_V1: &str = "schedules.list.v1";
    /// `peer.schedules.act`: another member's agent can pause or delete a schedule this machine
    /// keeps, under the rank guard this machine checks itself (#1713). A machine without it is
    /// named in the refusal, never asked.
    pub const SCHEDULES_PAUSE_DELETE_V1: &str = "schedules.pause_delete.v1";

    /// Every feature the network design names, in design order.
    pub const ALL: [&str; 42] = [
        NETWORK_V1,
        SPACES_SYNC_V1,
        RELAY_V1,
        DELEGATE_REMOTE_V1,
        TOOLS_FORWARD_V1,
        FORK_V1,
        MOVE_V1,
        FILES_PUSH_V1,
        ASSETS_PUSH_V1,
        CLIPBOARD_V1,
        PORTS_V1,
        PORTS_DIRECT_V1,
        PORTS_DIRECT_V2,
        PORTS_CACHE_V1,
        PORTS_ROUTE_V1,
        RELAY_FRAMES_V2,
        SETTINGS_FANOUT_V1,
        NOTES_FEDERATED_V1,
        OFFLINE_LISTS_V1,
        PREFERENCES_SYNC_V1,
        SECRETS_STORE_V1,
        LOGIN_BROKER_V1,
        UPDATE_V1,
        UPDATE_PROGRESS_V1,
        APP_UPDATE_V1,
        HARNESS_UPDATE_V1,
        MUSE_V1,
        GROUP_V1,
        PROVISION_V1,
        GROUPS_SYNC_V1,
        SKILLS_SYNC_V1,
        PLUGINS_SYNC_V1,
        RELAY_PAGE_V1,
        REMOVAL_PROOF_V1,
        ACCOUNTS_SYNC_V1,
        ACCOUNTS_LOGIN_HANDOFF_V1,
        REQUESTS_LOGIN_HANDOFF_V1,
        BROWSER_HANDOFF_V1,
        ACCOUNTS_WRITE_V1,
        LOGIN_BROKER_CHOICE_V1,
        LOGIN_BROKER_PER_KIND_V1,
        SCHEDULES_FRESH_SESSION_V1,
    ];
}

/// A machine's id: the daemon's `environment_id`, a UUIDv7 string.
pub type MachineId = String;

// ---- repository identity ----

/// What makes two checkouts the same logical project on different machines.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
pub struct RepoIdentity {
    /// The smallest hash in `git rev-list --max-parents=0 HEAD`. Absent for a shallow clone, whose
    /// "root" is only where the history was cut.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_commit: Option<String>,
    /// Every root commit, sorted. A repository with several roots (merged histories) matches a
    /// checkout that shares any of them. Empty from a daemon that predates this field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub root_commits: Vec<String>,
    /// The `origin` URL normalized to `host/owner/repo`: lowercase, no scheme, user or `.git`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

impl RepoIdentity {
    pub fn is_empty(&self) -> bool {
        self.root_commit.is_none() && self.root_commits.is_empty() && self.remote.is_none()
    }

    /// Every root commit known for this checkout, `root_commit` included.
    pub fn roots(&self) -> impl Iterator<Item = &String> {
        self.root_commit.iter().chain(self.root_commits.iter())
    }

    /// One string that names the repository on every machine, for maps keyed by repository
    /// (`AccountsShared::projects`): `root:<smallest root commit>`, or `remote:<host/owner/repo>` for a
    /// shallow clone.
    pub fn key(&self) -> Option<String> {
        if let Some(root) = self.roots().min() {
            return Some(format!("root:{root}"));
        }
        self.remote.as_ref().map(|remote| format!("remote:{remote}"))
    }
}

/// One member repository of a group project, named as its people know it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GroupRepo {
    pub name: String,
    pub repo: RepoIdentity,
}

/// A member repository a group thread works in, and the commit that holds its work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GroupMemberWork {
    /// The member's path in the sender's group folder ("." is the group folder's own repository).
    pub path: String,
    pub name: String,
    pub repo: RepoIdentity,
    /// The snapshot of the member's work (a fork or move: its branch and uncommitted changes; a worktree
    /// delegation: the base). `None` when the receiver needs no commit (a shared workspace).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// What a group project's thread carries to another machine instead of a single repository.
///
/// The receiver looks for a group project made of exactly `repos` (the same rule clients merge by), then
/// maps every member of `members` to its checkout there by repository identity. A partial match is
/// refused with the missing repositories named: nothing is transferred half way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GroupWork {
    /// Every repository of the sender's group project.
    pub repos: Vec<GroupRepo>,
    /// The members the thread works in (all of them unless a worktree chat left some out).
    pub members: Vec<GroupMemberWork>,
    /// The sender's group sync lineage for this group, when it has one: the target's group in the same
    /// lineage is the match even while their repositories differ for a moment. Older senders leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<String>,
}

/// Which group project a request is for, without any work: the group's repositories and its group sync
/// lineage. The target takes its group in the same lineage, else its group of exactly the same repositories.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GroupMatch {
    /// Every repository of the sender's group project.
    pub repos: Vec<GroupRepo>,
    /// The sender's group sync lineage for this group, when it has synced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage: Option<String>,
}

impl GroupWork {
    /// The identities of the group project, sorted: the key a group is matched by.
    pub fn repo_identities(&self) -> Vec<RepoIdentity> {
        let mut identities: Vec<RepoIdentity> = self.repos.iter().map(|repo| repo.repo.clone()).collect();
        identities.sort();
        identities.dedup();
        identities
    }
}

/// What `projects.repo_identity` stores for a project.
// N1: the design says a group project has "the sorted list" of its members' identities and
// §4.4 adds one column, so both shapes are one JSON value. A single project has `repo` and no
// `repos`; a group has `repos` (sorted), `repo` for its primary member and `members` by path.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ProjectRepoIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoIdentity>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<RepoIdentity>,
    /// A group's last identity of each member, by member path: a member whose folder is missing keeps
    /// its identity, so the group still matches the same group on other machines.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub members: std::collections::BTreeMap<String, RepoIdentity>,
}

// ---- membership operations (§2.3) ----

/// A machine as a membership operation describes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MachineDescriptor {
    pub machine_id: MachineId,
    pub name: String,
    pub os: String,
    /// Ed25519 public key, standard base64.
    pub signing_key: String,
    /// X25519 public key, standard base64.
    pub sealing_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts_name: Option<String>,
    /// The network port this machine listens on (§3.1) when it is not the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

/// How a machine was added.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum JoinVia {
    /// Same Tailscale user, no clicks.
    Auto,
    /// "Found on your tailnet · Add".
    Found,
    /// Six-digit code or QR.
    Code,
    /// A saved environment became a member.
    Migrate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoveReason {
    User,
    Stolen,
    Rejoin,
}

/// The kind-specific part of an operation body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpKind {
    /// Creates the network; the signer is the first member.
    Genesis { owner_login: String, tailnet: String, machine: MachineDescriptor },
    /// Adds a member.
    Add { machine: MachineDescriptor, via: JoinVia },
    /// Removes a member for good: tombstones the key and the Tailscale node id.
    Remove {
        machine_id: MachineId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts_node_id: Option<String>,
        reason: RemoveReason,
    },
    /// A last-writer register. Keys: `machine.<id>.name`, `machine.<id>.paused`, `broker`,
    /// `follow_updates`, `allow.<id>.<capability>`.
    Set { key: String, value: serde_json::Value },
    /// Joins two networks of the same owner.
    Merge { other_network_id: String, other_genesis: OpEnvelope },
    /// A kind this build does not know. It is kept, verified and gossiped, and otherwise ignored.
    #[serde(other)]
    Unknown,
}

/// The signed JSON body of an operation, parsed. The signed bytes are the envelope's `body`
/// text and are never re-serialized from this.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct OpBody {
    pub v: u32,
    pub network_id: String,
    /// Wall-clock time, for display only.
    pub at: DateTime<Utc>,
    /// `max(seen) + 1` when the operation was created; registers resolve by `(lamport, signer)`.
    pub lamport: u64,
    #[serde(flatten)]
    pub op: OpKind,
}

/// An operation as it is stored and sent.
// N1: the design says `body` is bytes and `signature` an Ed25519 signature; on the wire `body` is
// the exact JSON text (so it is the signed bytes) and `signature` is standard base64.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct OpEnvelope {
    /// `sha256(body)` as lowercase hex; the primary key.
    pub id: String,
    pub body: String,
    pub signer: MachineId,
    /// `ed25519(signer, OP_SIGNATURE_DOMAIN || body)`, standard base64.
    pub signature: String,
}

// ---- machines ----

/// Whether a machine can be reached right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MachineStatus {
    Online,
    /// Only a relay route works.
    Relaying,
    Offline,
    /// Paused by the owner: ops still sync, nothing else opens.
    Paused,
}

/// A harness on a machine, in the short form the Machines page shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct HarnessSummary {
    pub kind: ProviderKind,
    pub available: bool,
    /// Absent when the daemon cannot tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_in: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// One member as Settings → Machines shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MachineCard {
    /// Live progress, supported by update.progress.v1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<crate::DaemonUpdate>,
    pub machine_id: MachineId,
    pub name: String,
    pub os: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts_name: Option<String>,
    /// The machine's Ed25519 signing key, standard base64. A client pins it, so a route can only
    /// attach to this machine by proving that key (§3.2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_key: Option<String>,
    pub status: MachineStatus,
    /// This daemon.
    #[serde(default)]
    pub is_self: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub network_protocol: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<DateTime<Utc>>,
    /// The member relaying to this machine when `status` is `relaying`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_via: Option<MachineId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub harnesses: Vec<HarnessSummary>,
    /// This machine's local IANA time zone, from its presence (#732): a schedule editor can
    /// default and label wall-clock times in the keeper's zone before its list has loaded.
    /// Absent on a daemon from before presence carried it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// Capabilities this machine lets the machine this card is served from use (`allow.*` registers).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub allow: std::collections::BTreeMap<String, bool>,
    /// "Added by <machine>": the signer of the machine's `add` operation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_by: Option<MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_via: Option<JoinVia>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_at: Option<DateTime<Utc>>,
    /// How much of the last 7 days this machine was online, 0–1, as this daemon sampled it from
    /// heartbeats. `None` until a day has been sampled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online_ratio_7d: Option<f32>,
    /// Learned from the same samples: online less than about 22 hours on most recent days. Clears
    /// after sustained uptime. Never true for the machine serving the card.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub often_offline: bool,
}

/// What to do with a machine found on the tailnet that is not a member.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FoundAction {
    /// One click joins it.
    Add,
    /// The target cannot verify the clicker; the user enters the code shown on it.
    Code,
    /// It is in another network of the same owner.
    Merge,
}

/// A machine that answered the well-known endpoint but is not a member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FoundMachine {
    /// Opaque id for `network.add` and `network.merge`. It is the Tailscale node id.
    pub found_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub action: FoundAction,
    /// Set when the machine is in another network of the owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_network_id: Option<String>,
}

/// Why this machine cannot use Tailscale for discovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TailscaleIssue {
    Missing,
    Unresponsive,
    Stopped,
    SignIn,
    Approval,
    Starting,
    Offline,
    Unknown,
}

/// What the daemon knows about Tailscale.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TailscaleState {
    pub installed: bool,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<TailscaleIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailnet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_name: Option<String>,
    /// The network port the Tailscale listener holds, once bound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listening_port: Option<u16>,
    /// Tailnet lock is on; the doctor recommends it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_enabled: Option<bool>,
    /// Why the state is what it is, when it is not running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// N1: only the counts of §4.1's `OutboxSummary`; the outbox itself (v33) is M2.
/// Work waiting to reach machines that are offline or paused.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct OutboxSummary {
    pub queued: u32,
    pub failed: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrokerInfo {
    pub machine_id: MachineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub reachable: bool,
}

/// A discovery hint only. A saved pairing or separately trusted SSH connection is needed for setup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkSetupCandidate {
    pub node_id: String,
    pub name: String,
    pub address: String,
    pub online: bool,
}

/// Everything Settings → Machines needs, in one call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkStatus {
    /// Present on daemons that support guarded setup. Missing means the client must not auto-enable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured: Option<bool>,
    /// Tailnet devices that have not advertised Koko. Discovery does not grant shell access.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setup_candidates: Vec<NetworkSetupCandidate>,
    /// The master toggle ("Connect to your other machines").
    pub enabled: bool,
    /// Absent on a lone machine: the first membership operation sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_id: Option<String>,
    pub self_machine: MachineCard,
    /// Every member, this machine included.
    pub members: Vec<MachineCard>,
    pub found: Vec<FoundMachine>,
    pub outbox: OutboxSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker: Option<BrokerInfo>,
    pub tailscale: TailscaleState,
    /// The membership set's digest: the SHA-256 of the sorted operation ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    /// This machine was removed from its network and can rejoin.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub removed: bool,
    /// "Keep all machines on the same version": the `follow_updates` register. A member that sees a
    /// newer version on another member updates itself when it is idle.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub follow_updates: bool,
    /// "Keep this machine reachable when Koko is closed" and the login item behind it. Absent on
    /// daemons that cannot keep themselves running at login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_reachable: Option<KeepReachableStatus>,
}

/// What starts this machine's daemon at login while it is in a network (ADE-119).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LoginServiceKind {
    /// Windows: a per-user Task Scheduler task that runs at logon.
    TaskScheduler,
    /// macOS: a LaunchAgent in `~/Library/LaunchAgents`.
    LaunchAgent,
    /// Linux: a `systemd --user` service.
    SystemdUser,
    /// Linux without a user systemd: an XDG autostart entry, started by the desktop session.
    XdgAutostart,
}

/// `NetworkStatus::keep_reachable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct KeepReachableStatus {
    /// The setting, `settings.network.keep_reachable`.
    pub enabled: bool,
    /// The login item should exist now: the setting is on, the network is on and this machine is a member.
    pub wanted: bool,
    /// The login item this platform uses. Absent where Koko cannot register one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<LoginServiceKind>,
    /// The login item is registered for this data folder and starts this daemon's binary.
    pub registered: bool,
    /// This daemon was started by the login item.
    pub running: bool,
    /// Another service already starts a daemon for this data folder (a remote install's `kokod`
    /// service). Koko leaves it as it is and registers nothing of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external: Option<String>,
    /// Why the last registration or removal failed, and what to do next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Problems with a service that starts this daemon, each with what to do next (a systemd unit that
    /// stops everything when one agent runs out of memory).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

// ---- routes (§3.4) ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RouteKind {
    /// `ws://<tailnet ip>:<port>/ws`.
    DirectTailnet,
    /// `wss://…` from `--advertise-url` or Tailscale Serve.
    DirectAdvertised,
    /// A saved SSH tunnel from the old environment profile.
    Ssh,
    /// `<member route>/relay/<machine_id>/ws`.
    Relay,
}

/// One way to reach a machine. Routes are tried in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Route {
    pub kind: RouteKind,
    /// The base URL (`http`/`https`; the client derives `ws`/`wss`).
    pub url: String,
    /// The member a `relay` route goes through.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<MachineId>,
}

// ---- method params and results (§4.1) ----

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkSetEnabledParams {
    pub enabled: bool,
    /// Trusted setup may enable a never-configured machine, but must preserve an explicit choice.
    #[serde(default)]
    pub only_if_unconfigured: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkFoundParams {
    pub found_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkAddResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineCard>,
    /// The target could not verify the clicker; use `network.join` with its code.
    pub needs_code: bool,
}

/// Run on the joining machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkCodeCreateResult {
    /// Six digits.
    pub code: String,
    pub expires_at: DateTime<Utc>,
    /// Addresses the machine can be reached on.
    pub endpoints: Vec<String>,
    /// `koko://join?url=…&code=…&machine=<id>`.
    pub qr: String,
}

/// Run on a member with the joining machine's code.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkJoinParams {
    pub code: String,
    pub address: String,
    /// The joining machine is an environment a client already holds a token for (§2.4d): the
    /// `add` operation is recorded `via: migrate` instead of `via: code`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub migrate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRemoveParams {
    pub machine_id: MachineId,
    /// "This machine might be lost or stolen": writes `reason: stolen`.
    #[serde(default)]
    pub stolen: bool,
    /// Machines this one added that the user also removes.
    #[serde(default)]
    pub also_remove: Vec<MachineId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkPauseParams {
    pub machine_id: MachineId,
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRenameParams {
    pub machine_id: MachineId,
    pub name: String,
}

/// `network.relay_page.open`: mint a short-lived address on this relay member for one ticket page of `machine_id`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRelayPageOpenParams {
    /// The machine the page is on. Never the relay member itself.
    pub machine_id: MachineId,
    /// `/preview-proxy/<id>/…` or `/preview-files/<id>/…` (the whole ticket subtree), or `/visual-frame/<id>` /
    /// `/artifact-preview/<id>` with an optional query (that one document).
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRelayPageOpenResult {
    /// The relay page ticket; give it back with `network.relay_page.close`.
    pub ticket: String,
    /// `/relay/<machine_id>/page/<ticket>` followed by the requested path.
    pub path: String,
    /// The ticket root on this member the page stays under. Ends with `/` for a subtree.
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRelayPageCloseParams {
    pub ticket: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkClientGrantParams {
    pub machine_id: MachineId,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkClientGrantResult {
    /// A long-lived device token for `machine_id`.
    pub token: String,
    pub scopes: Vec<crate::Scope>,
    pub routes: Vec<Route>,
    /// The machine's Ed25519 signing key, standard base64, from the membership set. The client
    /// pins it before it first trusts a route, closing trust on first use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRoutesParams {
    pub machine_id: MachineId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkRoutesResult {
    pub routes: Vec<Route>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkAllowSetParams {
    pub machine_id: MachineId,
    /// A capability name: see `Scope::capability`.
    pub capability: String,
    pub allowed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkUpdateSkipped {
    pub machine_id: MachineId,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NetworkUpdateAllResult {
    pub started: Vec<MachineId>,
    pub skipped: Vec<NetworkUpdateSkipped>,
}

/// `peer.harness_updates.run`: a member asks this machine to update harnesses once each is idle.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerHarnessUpdatesRunParams {
    /// Empty: every harness this machine's own version check found a newer version for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kinds: Vec<crate::ProviderKind>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerHarnessUpdatesRunResult {
    /// The harnesses this machine queued.
    pub started: Vec<crate::ProviderKind>,
    /// Why nothing was queued, when nothing was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `network.follow_updates.set`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkFollowUpdatesParams {
    pub enabled: bool,
}

/// `network.keep_reachable.set`: turn "Keep this machine reachable when Koko is closed" on or off.
/// The login item is registered or removed before the answer.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkKeepReachableParams {
    pub enabled: bool,
}

/// `peer.update.start`: a member asks this machine to start its own self-update.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerUpdateStartParams {
    /// The version the caller wants this machine to reach. A machine already at or past it answers
    /// that it is current instead of looking at the release feed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerUpdateStartResult {
    /// The update is under way, or waits for the machine's running work to finish.
    pub started: bool,
    /// Why not, in words the Machines page can show ("Updates with the app", "Already up to date").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NetworkDoctorParams {
    /// One peer's checks only; absent runs everything.
    #[serde(default)]
    pub machine_id: Option<MachineId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DoctorStatus {
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DoctorCheck {
    /// A stable id such as `tailscale.running` or `peer.key_matches`.
    pub id: String,
    pub status: DoctorStatus,
    pub title: String,
    /// What to do next, when the check did not pass.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
    /// The peer a per-peer check is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<MachineId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DoctorReport {
    pub checks: Vec<DoctorCheck>,
    pub generated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct MachinesLoadParams {
    /// The thread whose workspace volume the disk figures describe. Absent for a
    /// machine-wide reading (the low-memory warning), which reports no disk figures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    /// Measure the per-process memory breakdown even at normal pressure. The
    /// diagnostics panel asks for it; the warning poll leaves it off so an idle
    /// machine never pays for a process-table walk.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub memory_detail: bool,
}

/// The operating system's memory-pressure level, where it reports one (macOS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryPressure {
    Normal,
    Warning,
    Critical,
    /// The system does not report a comparable level.
    Unknown,
}

/// One agent's estimated share of the combined footprint: a thread's harness and
/// the processes it started, or a server several threads share, grouped by provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryContributor {
    /// The thread to open to stop this agent. Absent for a shared server and for
    /// processes whose thread is gone or not the caller's to see.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    /// One process serving several threads, counted once under its provider.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shared: bool,
    pub bytes: u64,
    pub processes: u32,
}

/// What Koko itself is using, estimated per process and counted once each: the
/// desktop app, the daemon, agents and terminals with their child processes.
/// The byte figures are absent when nothing measured them (a warning poll at
/// normal pressure, or a system whose process table cannot be read).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MachineMemory {
    pub pressure: MemoryPressure,
    /// Show the low-memory warning: pressure is warning or critical and the
    /// combined footprint passed `threshold_bytes`, held through short dips.
    pub warning: bool,
    pub threshold_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminals_bytes: Option<u64>,
    /// The largest agents first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contributors: Vec<MemoryContributor>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct MachineLoad {
    pub cpu_percent: Option<f32>,
    pub cpu_count: usize,
    pub memory_total_bytes: u64,
    pub memory_available_bytes: u64,
    pub disk_total_bytes: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MachineMemory>,
}

// ---- machines.info ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CpuInfo {
    pub model: String,
    pub logical_cores: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryInfo {
    pub total_bytes: u64,
}

/// Per-machine data for the Machines page. Each machine serves it about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MachineInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<CpuInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gpu: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mem: Option<MemoryInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub harnesses: Vec<HarnessSummary>,
    /// The identity of every project on this machine, for repo mapping.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<RepoIdentity>,
}

// ---- peer.* (daemon to daemon) ----

/// `peer.ops.sync`: both sides send the ids they hold and receive the operations they lack.
// N1: the design says each side "sends the ids it has and the other pulls what it is missing";
// one request does both halves, so the answer carries the responder's ids and the operations the
// caller lacks.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerOpsSyncParams {
    pub digest: String,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerOpsSyncResult {
    pub digest: String,
    pub ids: Vec<String>,
    /// Operations the caller does not have.
    pub ops: Vec<OpEnvelope>,
}

/// `peer.ops.push`: new operations, pushed to every connected member and re-gossiped once.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerOpsPushParams {
    pub ops: Vec<OpEnvelope>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerOpsPushResult {
    pub accepted: u32,
    pub rejected: u32,
}

/// `peer.presence`: pushed on change and with the heartbeat.
// N1: `load` and `battery` are plain optional numbers; the design lists them without a shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PeerPresence {
    /// Live progress, supported by update.progress.v1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<crate::DaemonUpdate>,
    pub version: String,
    pub network_protocol: u32,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub harnesses: Vec<HarnessSummary>,
    /// This machine's local IANA time zone (#732), so a schedule editor on another device can
    /// name whose zone a wall-clock time is read in. Absent from an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// 1-minute load average divided by logical cores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load: Option<f32>,
    /// Percent, absent without a battery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub battery: Option<f32>,
    pub at: DateTime<Utc>,
}

/// `peer.client_token.mint`: B mints a device token for a client of A and returns it sealed to A.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PeerClientTokenMintParams {
    pub device_id: String,
    /// Shown as "<device> (via <A>)".
    pub label: String,
    /// The machines the asking client's own token came through before the caller, so removing any
    /// of them revokes the token minted here too.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lineage: Vec<MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<crate::Scope>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<crate::ClientRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_machines: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_projects: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerClientTokenMintResult {
    /// The token sealed to the caller's sealing key, standard base64.
    pub sealed_token: String,
    pub scopes: Vec<crate::Scope>,
}

/// `peer.device.revoke`: revoke a device's token on every member.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerDeviceRevokeParams {
    pub device_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RelayStreamKind {
    /// The WebSocket at `/relay/{machine_id}/ws`.
    Ws,
    /// A request at `/relay/{machine_id}/http/{*path}`.
    Http,
}

// N1: relayed frames are binary on the wire (§3.4). These are the JSON control messages and a
// text-safe carrier for `data`; N3 may switch `data` to binary frames without a protocol bump.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerRelayOpenParams {
    pub stream_id: u64,
    pub kind: RelayStreamKind,
    /// Path and query on the target, such as `/ws` or `/preview-files/…`.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Request headers, minus the relay member's own.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerRelayDataParams {
    pub stream_id: u64,
    /// Standard base64 of the bytes.
    pub data: String,
    /// Bytes the sender will accept next (the 256 KiB credit window).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit: Option<u32>,
    /// Marks a text frame on a WebSocket stream.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub text: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerRelayCloseParams {
    pub stream_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// ---- origins (§4.4) ----
//
// N1: the types exist now so later packages share them. `Thread.origin`, `Thread.inbound` and
// `Thread.moved` come with their columns in v34 (R1) and v35 (F2).

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OriginKind {
    Composer,
    Delegation { task_id: String },
    ToolCall,
    Fork,
    Move,
}

/// Where work that another machine started came from. Only a daemon sets it, and it never changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Origin {
    pub machine_id: MachineId,
    pub machine_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub operation_id: uuid::Uuid,
    pub kind: OriginKind,
    pub permission_cap: PermissionMode,
    /// Machine ids, oldest first; at most one in v1.
    #[serde(default)]
    pub hops: Vec<MachineId>,
}

/// A hidden, read-only thread on the target that records one origin thread's forwarded tool calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct InboundInfo {
    pub machine_id: MachineId,
    pub thread_id: ThreadId,
    pub title: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MoveState {
    Departing,
    Departed,
    Arrived,
}

/// A thread moved with "Continue on…" (design §7.2). `departing` holds the lease: the thread refuses
/// sends until the target confirms (`departed`, read-only with a link to `peer_thread_id`) or the move
/// is aborted (the field goes away). The daemon sets it; a stale copy of the thread never changes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MoveInfo {
    pub state: MoveState,
    pub peer: MachineId,
    /// The target's name when the move started, for the banner while it is offline.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub peer_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_thread_id: Option<ThreadId>,
    /// While `departing`: when the lease ends unless it is renewed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_until: Option<DateTime<Utc>>,
    pub operation_id: uuid::Uuid,
    /// The branch and snapshot commit the move carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// The commit request went out and no answer came back, so the target may or may not have the
    /// thread. The lease no longer expires; Retry asks the target, Abandon gives up.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub uncertain: bool,
}

// ---- settings ----

/// The `settings.network` section.
// N1: §3.1 names `settings.network.port` and the master toggle but gives no struct. `enabled` is off
// until the user turns it on (the desktop's network intro, Settings → Machines or `koko machines
// enable`); a settings file that already says `true` keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(default)]
pub struct NetworkSettings {
    /// A user has chosen on or off. Old saved switches are conservatively treated as choices.
    pub configured: bool,
    /// "Connect to your other machines".
    pub enabled: bool,
    /// The fixed port the Tailscale listener binds. When taken, the daemon tries the next six.
    pub port: u16,
    /// "Keep this machine reachable when Koko is closed" (ADE-119): while this machine is in a
    /// network with the network on, its daemon is started at login by a per-user login item, so the
    /// other members reach it with no app window open. Per machine like the rest of this section: it
    /// registers an item with this computer's own login, and a laptop may opt out where a desktop
    /// opts in.
    pub keep_reachable: bool,
    /// Keep bounded, read-only copies of peer lists on this machine.
    pub keep_network_data: bool,
    /// Members allowed to relay into this machine. Omitted preserves membership policy;
    /// an empty list refuses all incoming member relays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trusted_relays: Option<Vec<String>>,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            configured: false,
            enabled: false,
            port: crate::DEFAULT_PORT,
            keep_reachable: true,
            keep_network_data: true,
            trusted_relays: None,
        }
    }
}

// A missing network section is new; a legacy saved `enabled: false` could be deliberate.
// Keeping `configured: false` in newly serialized defaults makes that distinction durable.
impl<'de> Deserialize<'de> for NetworkSettings {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Saved {
            enabled: Option<bool>,
            configured: Option<bool>,
            port: Option<u16>,
            keep_reachable: Option<bool>,
            keep_network_data: Option<bool>,
            trusted_relays: Option<Vec<String>>,
        }
        let saved = Saved::deserialize(deserializer)?;
        Ok(Self {
            configured: saved.configured.unwrap_or(saved.enabled.is_some()),
            enabled: saved.enabled.unwrap_or(false),
            port: saved.port.unwrap_or(crate::DEFAULT_PORT),
            keep_reachable: saved.keep_reachable.unwrap_or(true),
            keep_network_data: saved.keep_network_data.unwrap_or(true),
            trusted_relays: saved.trusted_relays,
        })
    }
}

// ---- notifications ----

/// Notification: the whole status changed. Params: [`NetworkStatus`].
pub const NETWORK_CHANGED_NOTIFICATION: &str = "network.changed";
/// Notification: one machine changed. Params: [`MachineCard`].
pub const NETWORK_MACHINE_CHANGED_NOTIFICATION: &str = "network.machine.changed";

/// Bounded list fallback. These are observations, never replicated owner state.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkListSnapshot {
    pub machine_id: String,
    pub fetched_at: DateTime<Utc>,
    pub stale: bool,
    pub projects: Vec<crate::Project>,
    pub threads: Vec<crate::Thread>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct NetworkCachedListsParams {
    pub machine_id: String,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct NetworkCachedListsResult {
    pub snapshot: Option<NetworkListSnapshot>,
}
