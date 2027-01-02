# Koko field guide

Start with [installation and a first session](README.md#start-a-session). Return here when you need to divide work between agents, move a conversation to another account, or connect to a machine outside your desk.

| Goal | Jump to |
| :--- | :--- |
| Inspect a thread from the shell | [Terminal commands](#command-line) |
| Redirect an agent that is mid-turn | [While it works](#while-it-works) |
| Undo a turn or try another path | [Go back](#go-back) |
| Keep notes, tasks and timed runs | [Plan the work](#plan-the-work) |
| Bring back a native session | [Import and continue](#resume-a-conversation-started-elsewhere) |
| Give an agent the right amount of access | [Permissions](#full-access) |
| Let agents open and use web pages | [Browser use](#let-agents-use-a-browser) |
| Work across repositories and folders elsewhere | [Project folders](#project-folders) |
| Organize an ongoing project | [Coordinator](#the-project-coordinator) |
| Work with persistent teammates | [Koko Pals](#koko-pals) |
| Share what agents learn in a project | [Project memory](#project-memory) |
| Run from a phone or another desktop | [Device pairing](#connect-to-another-machine-over-tailscale) |
| Understand disk use | [Storage](#check-storage) |

## Keep the thread list short

Settle a thread when its work is done but its history and worktree should stay put. Hover its row in Activity or Projects, use its menu, the command palette, or the phone's long-press menu. Settled threads wait in the collapsed **Settled** group; reopening, or a new turn, brings one back. Settling never archives a thread. It stops what the thread started, and cleans its worktree's build output, only when the project asks for that under **Settings, Projects, When a thread settles**.

**Settings → General → Auto-settle inactive threads** settles threads with no new turn for the chosen time, from 30 minutes to 30 days. Pinned, working, waiting and unread threads stay active, and a thread's menu can exempt it with **Never auto-settle**. A project can use its own time instead under **Settings, Projects, When a thread settles**. A scheduled task that targets a thread should settle rather than archive it, since archiving makes scheduled runs fail.

**Settings → General → Archive settled threads** is off by default. Pick 7, 30 or 90 days and a thread that stays settled that long archives on its own, with its finished children, like archiving it by hand. Snoozed and failed threads stay settled, and so does a thread an enabled scheduled task keeps. Archived threads can be brought back from the Archived list.

<a id="while-it-works"></a>

## Talk to an agent while it works

A running turn does not lock the composer.

| You want to | Do this |
| :--- | :--- |
| Send something for later | **Queue follow-up**. It goes when the current work finishes. You can edit a queued message in place. |
| Change course now | **Steer now** guides the running turn on Claude Code, Codex, Grok Build, Cursor, Pi, Oh My Pi, Antigravity and Muse Code. Other agents queue instead. |
| Ask without interrupting | `/btw` asks a side question, answered from the transcript so far. The running agent never sees it. |
| Stop | **Stop generation**, or `/stop`. |
| Keep it on one objective | Set a thread goal. It is sent with every turn until you pause or clear it. |

Type `/` in the composer to see the commands. The agent's own commands appear there too, labelled with its name, and some show only when the agent or daemon supports them.

| Command | What it does |
| :--- | :--- |
| `/new`, `/fork` | Start a thread in this project, or branch from the last reply. |
| `/resume`, `/sessions` | Continue or browse saved sessions. |
| `/compact`, `/clear` | Compact context and keep the history, or start a fresh agent session with the transcript left in place. |
| `/reconnect` | Release an idle agent process and resume its history on your next message. |
| `/agents`, `/activity` | Start helpers, or see agents and background processes. |
| `/changes`, `/files`, `/terminal`, `/attach` | Open the diff, the file browser or a terminal, or attach files. |
| `/environment`, `/pr` | Branch, commit and pull request controls. |
| `/usage`, `/settings`, `/archive` | Tokens and cost, settings, or put the thread away. |

**Modes.** Beside the permission setting, the interaction mode changes how the agent approaches the turn. **Default** works as usual. **Plan** inspects and proposes, and refuses edits and mutating commands. **Debug** reproduces first, fixes the smallest root cause, then checks the original symptom.

**Compare models.** In the model picker, choose **Compare models** or Shift-click rows to send one prompt to several models, each run in its own worktree. It needs a Git project, and every run uses your quota.

<a id="go-back"></a>

## Go back when it goes wrong

- **Edit from here** on an earlier message. **Rewind** moves only the conversation. **Revert** also restores files, which undoes later edits, including yours.
- **Fork from here** on any settled reply tries another approach and leaves this one alone.
- The **Changes** panel shows the diff for the thread, the turn, uncommitted, staged, branch or a commit, and stages or unstages one hunk at a time.

Checkpoints cover files and the conversation. They cannot undo what a command did elsewhere, such as a push, a database change or a request already sent.

<a id="plan-the-work"></a>

## Plan the work: notes, tasks and schedules

**Notes** are Markdown, scoped to everything, a project or one thread. Agents can search and write them, filed as Preference, Decision, Convention or Gotcha, so what was settled once does not have to be explained again. Deleted notes are kept for 30 days.

**Tasks** show as a list or a board: Inbox, To do, Running, Needs review, Done and Canceled. Running and Needs review follow the latest run on their own; you set the rest. Give a task acceptance criteria and linked notes, then choose **Send to agent** or **Schedule**.

**Schedules** run a prompt daily, on chosen days, every few hours, after a run finishes, once, or on a cron line. An agent can propose one, and nothing runs until you approve it. The computer has to be on. For a missed run choose **Run once when possible** or **Skip that run**.

```sh
koko schedules list
koko schedules run <schedule-id>
koko schedules pause <schedule-id>
koko schedules resume <schedule-id>
```

`koko schedules create` takes exactly one of `--at`, `--every-hours`, `--after-finish-minutes`, `--daily`, `--weekly` or `--cron`; `--help` lists the rest.

## Work on two changes at once

Use a separate checkout when an agent is going to edit. For a first handoff, let one agent implement a small change and let a second inspect the diff against the same acceptance criteria. A reviewer can work from the change and its tests without inheriting an implementation agent’s uncommitted edits. Use a task for a durable owner and status, and a note for a decision you will need later.

```mermaid
sequenceDiagram
    actor Dev as You
    participant App as Desktop or CLI
    participant Host as Koko daemon
    participant Agent as Native harness
    Dev->>App: Pick a project and start a conversation
    App->>Host: Request a thread in the selected checkout
    Host->>Agent: Start the turn
    Agent-->>Host: Report actions, questions, and updates
    Host-->>App: Project the transcript and changed files
    App-->>Dev: Show the result for review
```

<a id="project-folders"></a>

## Work across folders in other locations

A project can include more folders than its main one: a service in another checkout, a shared design system, or a folder of specs. They can be anywhere on the daemon's machine. Koko records each one where it is and never moves or copies its files. A project can have up to 63 additional folders.

Open the project's **Folders**: on the desktop, use **Add projects or folders…** in the project's menu, or the same command in the palette; on the phone, use **Folders** on the project's screen. Then add the folders, and choose an access for each:

**Add a project…** in **Folders** adds another project on the same computer by its main folder alone. Its own additional folders, chats and settings stay its own, and a project that already includes this one is refused, so access never goes through a cycle.

| Access | What an agent can do |
| :--- | :--- |
| Read and write | Read and edit the folder. This is the default for a Git checkout. |
| Read only | Read the folder. Edits are refused. This is the default for a plain folder. |

A new chat gets every folder that can be reached, at the project's access. The composer's **Folders** chip chooses fewer folders, or narrower access, for a single chat. Once a chat starts, its folders stay fixed. Later project edits can take a folder or access away from the chat, but never add one. The agent is told each folder's path and access.

- **Harnesses.** Claude Code and Codex receive additional folders, and both enforce read-only access. Other harnesses don't receive them, so the default leaves the folders out, and an explicit choice is refused.
- **Full access** can't keep a folder read-only, so read-only folders stay out of a Full access chat.
- **Worktree chats** never write to a folder's shared checkout. Each read-write Git folder gets the chat's own worktree, on the chat's `koko/<thread>` branch. A plain folder can't be isolated, so it is read only. Removing the chat's worktree removes these worktrees too. Their work is kept first in the folder repository's `refs/koko/worktree-recovery/<thread>/folders/<folder>` refs.
- **Files, search, terminals and Git.** In the Explorer, the folder switcher opens a folder's files, and **Open a terminal in** starts a terminal there. In the environment panel, **Git acts on** chooses which folder the status, commit, push, staging, stash, branch and pull request rows use. In the Changes tab, the **Commit** source has a folder picker when the chat has Git folders, so its history and commit diffs read the folder you pick. Switching branches works in a folder's shared checkout; a folder with its own worktree for the chat keeps the chat's branch. A read-only folder shows its status, branches and stashes, but refuses commits, pushes, staging, stashes, branch switches and pull requests.

If a folder moves, **Locate** in **Folders** points the same folder record at its new home, keeping its name and access. Chats that already started keep the old path and lose the folder; new chats get the new home. The same goes for the main folder: when it is missing, **Locate** on the Main row points the same project at its new home, keeping its name, icon, chats and additional folders. A main folder that is still there never moves this way.

From a shell:

```sh
koko projects folders list <project>
koko projects folders add <project> ~/src/api ~/docs/specs --read-only
koko projects folders access <project> specs read-write
koko projects folders locate <project> specs ~/docs/specs
koko projects folders locate-main <project> ~/src/web
koko projects folders remove <project> specs
koko projects folders import-workspace <project> ~/src/checkout.code-workspace
koko new -p <project> --folder api --folder specs:ro "Update the checkout flow and its spec."
koko new -p <project> --no-folders "Only the main folder this time."
koko git <thread> --folder api
koko commit <thread> --folder api -m "Add the checkout route"
koko pr create <thread> --folder api
```

`--folder` takes a folder's alias or id. Add `:ro` for read only. Older daemons without folder support reject these commands with a message, and nothing is changed.

`import-workspace` reads only the folder entries of a `.code-workspace` file, resolving relative paths against the file. It previews each folder with its access and asks before saving, unless `--yes` is given. The main folder and folders already in the project are skipped. Settings, tasks and extension lists in the file are ignored and never run.

**Mixed versions.** Each part works only where the daemon advertises it: `projects.roots.v1` for the folder list and new-chat choices, `projects.roots.files.v1` for files, search and terminals, and `projects.roots.git.v1` for folder worktrees and Git. An app connected to an older daemon hides these controls. An older app connected to a newer daemon gives new chats the project's default folders, and doesn't show the folder views. Removing a folder from a project never deletes its files.

<a id="command-line"></a>

## Use the same daemon from a shell

Enable the terminal command from **Settings → About**. The Mac symlink goes to an existing on-PATH `~/.local/bin` or, with administrator confirmation, `/usr/local/bin`. On Windows the installer adds the app’s `bin` folder to your user Path, so open a new terminal. On Linux the link lives in `~/.local/bin`, pointing to the package installation or the AppImage-managed CLI copy. The About row detects a competing older `koko` earlier on PATH.

```sh
koko status
koko providers
koko new -p . --worktree "Trace how the first screen opens."
koko new -p . --interaction plan "Plan the export change before touching code."
koko threads
koko send <thread-id> "Summarize the changes and their checks."
koko send --interaction debug <thread-id> "Reproduce the failure before fixing it."
koko ls <project-id> src
koko terminal run <thread-id> "git status"
koko watch
```

`koko status` is the readiness gate for scripts and supervisors. It discovers the origin recorded for the data directory (`--data-dir` chooses another), verifies that the answering process is the daemon recorded there before trusting its health report, and reports whether startup and projection are ready. It never starts or stops anything. `--url http://host:port` probes an explicit origin instead; the URL must be http or https without embedded credentials, and identity is still verified against the token. Add `--json` for the stable machine-readable shape. Exit codes: 0 ready, 2 discovery failed, 3 unreachable, 4 identity mismatch (wrong process or wrong data directory), 5 verified but not ready.

<a id="check-storage"></a>

## Find out what is using disk

**Settings → Storage** and `koko storage stats` describe the connected daemon host. Use `--json` for before/after records. `koko storage reclaim` compacts unused database pages and preserves conversations. For build products, use the project’s own cleanup tools. Before removing a Git worktree, check its branch, active use, and local changes. An unmerged checkout can be the only copy of an agent’s work.

<a id="resume-a-conversation-started-elsewhere"></a>

## Import and continue an existing session

Use **Resume session**, `/resume`, `/sessions`, the project menu, or the command palette. Filter saved sessions by harness and project, then search by title, directory, or native ID. Choosing an already imported session reopens its Koko thread, including archived ones. The import reads existing messages and tool history up to 64 MB. It keeps the original working directory and does not rerun tools, reconstruct old checkpoints, or attribute historical costs to Koko.

Claude Code, Codex, OpenCode, Pi, Oh My Pi, Grok Build, Cursor, and Muse Code are supported by this picker. Cursor SDK IDs begin with `cursor-sdk:`. Its older CLI sessions retain the ACP path. Cursor editor/cloud-only history stays outside this local import. The original project folder must exist. Close another process that has the native session open if it refuses continuation.

```sh
koko sessions --provider codex --query "session picker"
koko resume --provider codex <native-session-id>
koko send <returned-thread-id> "Pick up the investigation from here."
```

<a id="full-access"></a>

## Decide how much authority each agent gets

The default for new threads and imports is Supervised where supported. Explicit permission requests either map to an enforceable provider mode or fail. A provider that lacks a restricted mode cannot silently obtain Full access. This is relevant for legacy Antigravity, Pi/OMP Auto, Muse Code's edits, and interactive approval modes on Cursor SDK.

| Harness | Full access behavior |
| :--- | :--- |
| Claude Code | Launches with `--permission-mode bypassPermissions --allow-dangerously-skip-permissions`. |
| Codex | Uses approval policy `never` and `danger-full-access` sandbox policy. |
| OpenCode | Applies a wildcard allow rule. |
| Pi and OMP | Uses their yolo approval behavior. |
| Cursor SDK | Disables its sandbox and automatic review. |
| Muse Code | Starts with `--disable-sandbox` and allows every request. |

Koko records automatic tool approvals in Full access. Provider questions, plan confirmation, forms, elicitations, and secret delivery still await an answer. For idle threads, Claude and OMP resume under the new mode, while Codex, Pi, Cursor, and OpenCode 2 can switch in place. OpenCode 1 keeps its launch-time rules and Koko handles resulting approvals. During a running turn, the new launch mode begins after the turn while Koko allows permission requests already arriving.

<a id="security-boundaries-and-untrusted-inputs"></a>

### Git isolation and operating-system access

Git checkouts separate edits. Providers still have the filesystem, network, environment, and credentials permitted to their processes. Use a dedicated user, VM, container, or firewall for workloads that require a host boundary. Give high-privilege sessions minimal credentials and avoid ambient deploy or SSH authority. On Windows, Cursor Auto-review does not provide filesystem sandboxing. Pi’s extension and OMP’s approval tiers operate inside the provider. On Windows their temporary files inherit the temp directory’s ACLs, so use a locked-down user and directory when that matters.

A repository, preview, build log, or MCP response can contain instructions you did not authorize. Keep explicit approval for high-impact actions and constrain access independently of what the agent says. See [the disclosure policy](SECURITY.md) and [traffic inventory](NETWORK.md).

<a id="let-agents-use-a-browser"></a>

### Let agents use a browser

Turn on **Settings › Browser use**, or run `koko browser on`, and agents get a private browser for each chat. They can check the web app they are changing, read documentation and use sites. Koko downloads the browser once and runs it out of sight, so it works the same on a server, on another machine of your network and from the phone. Type `@Browser` in a message to ask for it.

- **Watch.** While an agent uses the browser, a live view shows the page and each step in the corner of the chat. Open it larger to see the tabs and the address.
- **Sign in.** When a page needs a password or a one-time code, a card asks you for it, like the one for `sudo`. It names the site it goes to, and Koko types it into the page for you. The agent only learns that the field was filled: Koko keeps the value out of its text, pictures and steps, and never saves it. You can also cancel, or take control and sign in yourself.
- **Step in.** Take control to click, type and scroll yourself, then hand it back. Card details and payments are always yours: the agent asks you to take over for them.
- **Stop.** Stop ends the running step and keeps the agent out of the browser until your next message, or until you take control and hand it back.

| Permission mode | When the agent asks |
| :--- | :--- |
| Supervised, Accept edits | The first time a chat opens a site, and whenever Approve for me asks |
| Approve for me | Before a step that sends, publishes or deletes something or that Koko cannot read, before giving a site a file or a long text from another site, and before opening an address on your network |
| Full access | Never |

Pages on your own computer count as one site. **Always allow** on a card adds the site to the list in Settings, where you can also block sites. The browser has none of your sign-ins, and forgets its own when the chat's browser is closed or Koko restarts. After a restart the chat's tabs open again, signed out. [Pals](#koko-pals) use it too, each with its own switch. See [what pages can never do](SECURITY.md#pages-in-the-agents-browser).

<a id="opencode-versions"></a>

### Match the provider version

Koko supports OpenCode 1.10+ in the 1.x line and 2.2+ in the 2.x line. OpenCode 2.0 and 2.1 lack the expected API, and 3.x needs separate support. Use `opencode upgrade` when the provider list reports an unsupported version. OpenCode’s last matching permission wins.

| Requested mode | OpenCode 1 | OpenCode 2 |
| :--- | :--- | :--- |
| Supervised | Ask by default, with allowances for read/glob/grep/list/todowrite/question/skill/task/lsp. | Ask by default and allow read/glob/grep/list/question/skill/subagent. |
| Accept edits | Allow by default and ask for bash, webfetch, websearch, external_directory, and doom_loop. | Apply the same pattern with shell in place of bash and no doom_loop rule. |
| Auto | Allow by default, with external_directory and doom_loop requiring approval. | Allow by default and ask about external_directory. |
| Full access | All operations receive an allow rule. | The same wildcard allow applies. |

OpenCode 2 accepts session instruction entries and in-place mode changes. Its forms use the standard question UI. Neither branch offers Koko effort controls.

<a id="grok-build"></a>

### Grok Build, and moving from Cursor

Cursor's agent is Grok Build now, so Koko lists them as one harness. Install the `grok` CLI on the daemon host, version 2.0 or later for the Cursor models, then sign in under **Settings → Accounts → Add account → Grok Build**. Each account keeps its own login, so you can add several.

The model picker shows Grok's own names, reasoning efforts, speed and context sizes. All four permission modes, Plan, questions, steering and subagents work.

Chats you started on Cursor keep running on Cursor's SDK with their sign-in. New chats, schedules and delegated agents that still ask for Cursor run on Grok Build with the same model. They stay on Cursor while the host has no signed-in Grok Build that lists that model.

<a id="muse-code"></a>

### Muse Code

Install Meta's `muse` CLI on the daemon host, version 1.4.3 or later:

```sh
curl -fsSL https://dev.meta.ai/install.sh | bash
```

On Windows, run `irm https://dev.meta.ai/install.ps1 | iex` in PowerShell, then `muse sandbox windows setup` once. Until that is done, Muse refuses every command outside Full access.

Sign in under **Settings → Accounts → Add account → Muse Code**. The page shows a code: check that it matches the one Koko shows. Each account keeps its own login and shares your skills and conversations. Muse finds a second account's login through `XDG_CONFIG_HOME`, so commands it runs there, such as `gh`, look for their settings in that account's folder too. To pay by API key instead, set `META_API_KEY` in Muse Code's environment under **Settings → Agent providers**. A key that is only in your shell is ignored, so it is never billed by accident.

None of Muse's permission profiles ask before it edits a file in the project, so Koko does not offer Ask for approval:

| Mode | What Muse does |
| :--- | :--- |
| Approve edits | Edits files freely and asks before commands and other tools. |
| Approve for me | Muse's own reviewer decides, and asks you when it is unsure. |
| Full access | No sandbox and no questions. |

New chats use Approve edits when your default is Ask for approval. Plan mode writes nothing. A side chat starts in Plan mode for the same reason.

Muse's skills appear when you type `/`, with `/goal` to set, pause, resume or clear its goal. Koko can compact, steer, fork and rewind a Muse chat, and follows its subagents and background commands. A workflow's agents show their progress only.

<a id="cursor-sdk"></a>

### Keep older Cursor chats signed in

Install Node.js 22.13+ and npm on the daemon host. The commands below install and sign in the local SDK; a chat that needs its sign-in back also offers it, and **Settings → Accounts** lists it. The process uses the official SDK login independent from Cursor app or CLI sign-in, or the configured `CURSOR_API_KEY`, which takes precedence.

```sh
koko cursor install
koko cursor login
koko cursor status
```

Fresh SDK sessions use Auto-review by default unless configured for Full access. The SDK offers automatic review and Full access. It cannot implement human tool approval prompts, and old ACP sessions continue using their own controls. Koko’s per-app computer-use consent is separate. The [Cursor implementation reference](crates/koko-drivers/src/cursor/README.md) lists the exact pin, installation paths, supported inputs, and unsupported capabilities.

<a id="pi-and-oh-my-pi"></a>

### Configure Pi or Oh My Pi

Install and sign in to the chosen CLI on the daemon computer. `koko providers` shows the separate Pi and OMP entries. For OMP, choose environment, unnamed default, or named profile under **Settings → Agents → OMP profiles**. Project profiles override the provider environment, then the daemon environment. `PI_PROFILE` is only consulted when `OMP_PROFILE` is absent. The worktree follows its registered project, and an existing chat keeps the profile from its first start. Importing and listing saved sessions should use that same project/profile.

```json
{
  "providers": {
    "omp": {
      "env": {
        "OMP_PROFILE": "personal"
      },
      "project_profiles": {
        "/path/to/registered-project": "work"
      }
    }
  }
}
```

A profile is chosen before a conversation starts. A daemon that frees a warm provider process still restores a saved session with the bound profile. Select the registered project when listing or resuming from the CLI so discovery reads the correct profile. New names use the harness’s lowercase naming syntax. The [Pi integration contract](crates/koko-drivers/src/pi/README.md) records the maintainer rules behind these controls.

<a id="antigravity"></a>

### Set up Antigravity

Install and authenticate Google’s `agy` CLI on the machine running Koko. Version 1.5.0 or later can provide ACP and approval requests. The fallback transport works only with Full access. Confirm the detected version and permission selection before starting a new thread. The [Antigravity parity bar](crates/koko-drivers/src/antigravity/README.md) records what each transport must preserve.

<a id="working-with-other-threads"></a>

## Delegate from a conversation

Ask a thread to start a helper for work it can hand off. The sidebar and **Agents** panel list the linked conversations. Use **Main thread** to return from a worker. New editing workers start from a Git commit in their own checkout and do not acquire the parent’s uncommitted files. Research and review can also run outside Git. Review the worker’s changed files before combining them.

Mention a past thread through the desktop `@` picker or the mobile composer to give it as a reference. Reading context does not wake the referenced thread. A request sent to a busy thread queues and carries the original sender. An isolated worker cannot wake a thread in the main checkout and can return its result to its parent. The default concurrency limits are four ordinary helpers, six Coordinator helpers per project, and two delegation levels.

<a id="the-project-coordinator"></a>

### Use a Coordinator when work recurs

A project can have one resumable Coordinator. Open it from the project, set its harness and mode in the draft, and send your first brief. An abandoned draft creates nothing. Archiving a Coordinator opens the slot for another. Its setup interview can create or update the Brief and propose settings for you to confirm. **Redo setup** starts that interview again.

| Project note | Owner and purpose |
| :--- | :--- |
| Brief | The user edits a pinned description of goals and rules. |
| Setup | The Coordinator researches and writes build and test instructions, or delegates the research. |
| Memory | Shared working notes. An agent can fully edit notes it created and append to the rest. |

A Coordinator delegates mutations rather than editing directly. Claude Code, OpenCode, and Pi/OMP restrict its native tool list. Codex and Cursor cannot enforce that tool subset, so the app discloses that their Coordinator edits are not blocked by the provider. The Coordinator starts each child with references and the project note index. You can opt to attach the brief to all new project threads. Later updates reach the Coordinator on its next message.

Use Delegation settings to choose when to ask for a plan, where children work, and which harness/model/effort each specialty receives. The Coordinator reviews and commits via Koko Git tools. Push and PR creation request approval unless you enable their explicit setting. PR merges always ask. A stopped or idle Coordinator can switch harness without losing its Koko conversation. Legacy Coordinator records were archived with their brief, setup, and worker history retained.

```sh
koko coordinator get <project-id>
koko coordinator open <project-id> --provider claude-code --message "Keep changes small and testable."
koko coordinator setup <project-id>
koko history read <thread-id> --limit 50
```

Opening again returns the existing thread. `--message-file -` reads an opening message from standard input. History can page backward or within long content with `--before-seq`, `--message-seq`, and `--text-offset`.

<a id="koko-pals"></a>

## Work with Koko Pals

A **Pal** is a named, long-lived agent with its own profile, avatar, `SOUL` personality instructions, user context, scoped memory, routines, and one continuous conversation. Ordinary thread lists keep Pal conversations separate so your project feed stays uncluttered.

- **Create and pick a model.** Start from a preset portrait (including built-in **Riri**), upload a square avatar or choose an emoji, or describe a Pal in plain words to draft its profile and personality. Every Pal requires an explicit model choice before its first turn rather than falling back silently to a default agent.
- **Memory, routines, and learning.** Pals read and save scoped memories, show memory receipts under replies, and support nightly review and weekly tidy routines. Pause, resume, restart, duplicate, hide, export, or delete a Pal (with an option to keep its chat as an ordinary thread).
- **Desktop layout.** The left sidebar shows Pals in a 4-column grid that you can reorder by drag and drop or via **Move up** and **Move down** in the right-click menu. Inside a Pal chat, sending delivers directly without interrupting active background work; a floating avatar and status chip sit above the transcript, clickable delegation and relay cards open child threads, and a bottom desk strip tracks live background work. Clicking the avatar or chip opens the 4-tab **Pal details** sidebar (`PAL · v0.1`): **Work**, **Safety**, **Mind**, and **Device** (with **Computer use** and **Browser use** controls).
- **Group chats.** Put multiple Pals in one conversation with member avatars, `@mentions`, shared plans, attachments, and Pal-to-Pal handoffs. Groups open directly in the main chat area.
- **Browser.** With [Browser use](#let-agents-use-a-browser) on, a Pal can open sites as any agent can, and you watch it in its chat or in the corner of a group. Turn it off for one Pal under **Capabilities** in its settings, or on its page on the phone. In a chat app where other people can write, a Pal never asks for a password or hands you the browser: do those from its chat in Koko. Both rules also hold for agents the Pal starts on the same computer.
- **Chat channels and packages.** Connect Slack, Telegram, or Discord in Pal settings to talk to a Pal outside Koko (outbound connections are listed in [where traffic goes](NETWORK.md)). Export a Pal as a portable package or move it between paired computers.
- **Mobile companion.** On the phone, **Pals** sits beside **Home** in the default bottom bar (`Home`, `Pals`, `Tasks`, `Menu`, plus `Search`), using the bot icon, with **Schedules** waiting in **Menu**. See the [mobile Pals guide](apps/mobile/README.md#pals).

<a id="project-memory"></a>

## Let agents remember a project (experimental)

Turn on **Remember what agents learn** under **Project memory** in **Settings → Memory**, on the desktop or the phone. It is off by default and marked **Experimental**: it can miss or misread things, and it may still change. From then on, Koko keeps for each project the rules you give ("never round before tax"), decisions, commands that failed and how they were fixed, and finished work. Every new session in that project starts with a short index of them, whichever agent runs it, and can look up the rest.

- **No model is asked.** When a turn ends, fixed rules read it on this machine. They know corrections in English, Spanish and Indonesian, and hide what looks like a credential before anything is kept. The memories are saved on this machine; an agent that starts in the project gets the index in its instructions, so its provider sees it like the rest of the chat.
- **Only you speak for you.** A chat another agent drives adds fixes only, and can read but not save. Pals keep their own memory.
- **See and delete it.** Pick the project under **Whose memories** to read, edit or delete an entry, or delete all of it. Rewinding a chat also forgets what the removed turns taught, and removing a project deletes its memory.
- **Off means off.** Agents stop reading and adding to it. What was saved stays until you delete it.

The rules come from an MIT-licensed project, with changes; see [how they are built](crates/koko-daemon/blood/project-memory/README.md).

<a id="asking-for-secrets"></a>

## Enter a credential through its own card

`koko_request_secret` shows a label, reason, and masked entry. Saving replaces only the requested variable in an ignored workspace file, normally `.env`. The agent receives whether you saved it and the transcript uses `[redacted]`. A tracked destination or a file Git would include must be corrected before the tool writes. Declining leaves it unwritten.

You can also add a secret yourself: **Add a secret to this workspace** in the command palette opens the same masked entry, where you name the variable and the env file. The same checks apply, and the confirmation names only the variable and file.

When an MCP server's form asks for a password, token, or API key, that field is masked with a Show/Hide toggle on desktop and mobile, and the stored copy of your answer shows `[redacted]` for it. The server still receives the real value; ordinary form fields stay plain.

## Choose an account and understand what keeps running

Named provider accounts keep native session and sign-in directories. Set a harness default, then override it per project or conversation when needed. Existing turns, admitted queued work, and background services retain their original account. Following defaults chooses the account on the next message, while favorites and recent choices stay with each account.

Each named account also gets a stable command in Koko terminals: an account named Work on Claude Code runs as `claude-work`, with that account's directory and environment, while plain `claude` still means your terminal login. Commands appear in new terminals, follow renames, and vanish when the account is removed or its provider is disabled. Koko keeps them in its own folder (`$KOKO_ACCOUNT_COMMANDS`, with a `README.txt` listing them) and never edits your shell startup files. A command name that already runs a program on your machine is skipped and reported there instead of shadowing it. Secret values are never written into the command files; an account that needs one resolves it through Koko's secret store when the command runs. Cursor accounts sign in through Koko's own runtime and have no terminal command.

Moving to another account or harness keeps the Koko thread, draft, files, and tasks. A compatible native session can catch up. When it cannot, Koko starts a new provider session with bounded attributed context. The move does not bring underlying processes, tool state, or hidden reasoning. **Switch and continue** offers a choice after a confirmed quota interruption. Account rotation remains explicit.

| Background control | Initial setting | Behavior |
| :--- | :--- | :--- |
| `session_idle_minutes` | 10 minutes | Release an idle provider process while retaining resumable history. |
| `max_idle_sessions` | 4 | Keep the most recently used idle processes warm. |
| `prewarm_first_turn` | on | While a new local chat's first message is being written, start its provider session early. It counts against `max_idle_sessions`, is released when the draft is abandoned, and is used only when the first turn starts exactly as predicted; worktree, group, and additional-folder chats start cold. |
| `terminal_idle_minutes` | 60 minutes | Close unattended terminals when they have no foreground work. |
| `daemon_idle_exit_minutes` | 0, disabled | Optional exit for desktop-started daemons. External clients cannot restart one that exits. |

Terminals keep the last 5,000 lines (up to 8 MiB) of output in daemon memory, 64 MiB across all terminals, so reconnecting replays a long build's tail instead of losing it. **Settings → Storage** shows the retained total as Terminal history while any is held. To choose the shell new terminals open, set `KOKO_TERMINAL_SHELL` in the daemon's environment to an executable name or full path (no arguments). The override applies to new shell terminals only, never to agent commands or setup scripts; when the named shell is missing or cannot start, Koko logs why and opens the default shell instead.

`koko activity` shows clients, provider processes, terminals, and queued work. On a machine network, **Keep reachable** can register a per-user Windows scheduled task, macOS LaunchAgent, or Linux user service/autostart entry. Leaving the network or turning off `network.keep_reachable` removes it. Reachable daemons stay exempt from idle exit and reconnect promptly on wake or peer recovery. `koko machines doctor` checks registration and the Linux `OOMPolicy=continue` setting.

### Sign in to Claude Code on each machine

Claude Code signs in on every machine on its own. A Claude subscription login is for Claude Code on the machine that signed in, so Koko never reads its OAuth token to send it to another machine, and it never labels itself as another client: Claude Code's requests carry Koko's own `koko` entrypoint. Run `claude` and sign in on each machine you use, or push an Anthropic API key (`ANTHROPIC_API_KEY`) to your other machines instead.

### Lend credentials only between trusted machines

Only Codex and omp sign-ins can be lent; Claude Code sign-ins are not. Prefer separate native logins. Cross-machine logins and secrets depend on peer scopes and lender provider opt-in, and picking a lender does not re-enable a disabled permission. A loan lasts at most eight hours and renewal checks account, peer, generation, and revocation. Use `login.broker.status` to inspect a lease or `login.broker.revoke` to end it. Pushed secrets cannot replace a local secret, plaintext settings entry, or another peer’s pushed value.

The borrowing host keeps active credentials in memory and can supply them to the native child. A same-user process or host diagnostic may still inspect that environment. Only lend to a host you trust. A default native account sign-out requires a local bootstrap client. Revoking a loan stops Koko renewing it but does not invalidate a copy the borrower already holds at the provider; to recover from a compromised borrower, also sign out and back in on the lender. The full policy is in [credential lending](CREDENTIAL-LENDING.md).

<a id="reviews-and-visual-replies"></a>

## Review changes and rich output

Use **Pull requests** or the conversation’s Review panel. Drafts stay tied to the exact reviewed head, so recheck a changed head before sending. Submit edits, comments, changes requested, merge, and close as separate actions. **Send to agent** forwards selected findings and can reuse its repair conversation. For GitLab sign in with `glab` on the repository host. GitLab.com is recognized directly. For a self-hosted forge, add its HTTPS hostname to `koko.gitLabHost` and sign in to that host. If the instance serves HTTPS on a nonstandard port, register `host:port` instead. SSH remotes then use that port for the web and API address, since an SSH remote cannot name it.

```sh
git config --global --add koko.gitLabHost gitlab.example.com
glab auth login --hostname gitlab.example.com
```

Thread worktree removal checks running work, shared ownership, processes, terminals, and ignored files. Confirmed recovery retains tracked and untracked work for a future continuation. Automatic cleanup is opt-in and limited to eligible archived threads.

### Diagrams, local previews, and Claude publication

Desktop Mermaid blocks can switch between Preview and Source, open a larger view, or copy the definition. Incomplete, invalid, or oversized diagrams retain readable source. Strict rendering and lazy document lifetime keep the rendering context separate from the thread.

The built-in HTML tools can return a screenshot and console diagnostics or publish a durable, inline visual. Preview uses the pinned headless browser when needed. The sandbox runs its own scripts, pauses when hidden, and supports inspection and saving. Users can open supported source assets directly from artifacts. OMP answer recovery appends a correction only after matching the native session’s text, reasoning, and tool order. Original events stay intact.

```sh
koko visuals preview <thread-id> report.html --screenshot report.png
koko visuals publish <thread-id> report.html --title "Review summary"
```

For Claude or Codex, use **Integrations** on desktop or the conversation’s connector/plugin menu on mobile. Provider installation and sign-in scopes remain in force. A Claude plugin install uses native user scope for a new install and preserves scopes for existing ones. Restart the agent session after changing plugins. The composer exposes installed skills and connected apps when supported.

Claude’s **Artifacts** view previews HTML, Markdown, or SVG from files up to 1 MB within the thread’s workspace. Local HTML/SVG blocks remote requests and has an isolated origin. Hosted publishing only works when the Claude account and CLI expose the native tool and return a successful receipt. **Share and versions** opens the hosted page, where Claude manages permissions, connectors, and versions.

<a id="connect-to-another-machine-over-tailscale"></a>

## Pair over a private network

Run `koko pair --tailscale` on a daemon host already on your tailnet to make its listener reachable over the private Tailscale interface. The equivalent desktop setting is **Reachable over Tailscale** in the device pairing screen. For HTTPS over the same network, run Tailscale Serve in front of the loopback listener. Koko detects a matching active proxy but does not configure it or open firewalls.

A code works once for ten minutes. Generate one per client. Paste the full invitation into **Switch environment → Add environment** on desktop, or scan it from mobile. When a daemon already serves work, generate a new code with the CLI rather than starting a second process against the data directory.

New pairings use the scoped Agent role. Legacy Operator and Admin require explicit consent and add terminal or management capabilities. An upgrade preserves stored scopes and daemon-side checks apply across transport and clients.

On a host with no screen, `koko pair` prints the code, the host identity, and each address with its invitation. The invitation carries the host identity, and the joining device refuses a host that answers with another. A device that uses the code only asks to join: it gets no access until you approve it on the host. While `koko pair` waits at a terminal, it shows who is asking (the name the device chose, the role it would get, and the address the request came from) and asks you to approve; anything but `y` rejects it. Otherwise it prints the commands: `koko pair status <pairing-id>` shows who is asking, `koko pair approve <pairing-id>` lets the device in, and `koko pair reject <pairing-id>` refuses it. A request lapses 10 minutes after the device asks. Once a device joins, `koko pair` names it, its role, and the `koko tokens revoke` command that removes it. `koko pair cancel <pairing-id>` withdraws a code no device has joined with yet; stopping the wait does not. At a terminal it also draws a QR code. Output to a pipe or log gets no QR and returns at once. Use `--no-qr` to leave out the QR code, `--no-wait` to return at once, or `--wait` to wait from a script. `--no-approval` lets whoever presents the code before it expires join at once with the role chosen here, as invitations made in the desktop app still do, so keep such a code out of shared logs and chat. The desktop and phone apps show that they are waiting for approval and finish joining once you approve.

<a id="remote-control"></a>

### See and use another computer's screen

Remote control shows a paired computer's screen in Koko on your desktop or phone, and lets you use its mouse and keyboard. It is off until someone at that computer turns it on under **Settings → Remote control** in its own Koko app. Nothing else can turn it on: not a paired device, not an agent, not the CLI.

Then connect from another desktop with **Remote control** beside the machine in **Settings → Machines**, or by typing "Remote control" in the command palette. On the phone it is in the machine's menu.

- **It asks first.** The controlled computer asks each time, and closes the question after a minute. Whoever is there can choose **Allow once**, **Always** or **Don't allow**. A device can also be limited to watching.
- **It shows.** While someone is connected, a notice with a **Stop** button stays on top of the controlled screen. Stopping there takes effect at once.
- **It ends by itself** after 30 minutes without mouse or keyboard, or 4 hours of only watching.
- **Only Operator and Admin pairings can ask.** Phones and computers paired as Agent, the default, or Viewer can't. Pair those again from **Settings → Paired devices** and choose Operator. The desktop apps of machines in the same Koko network can already ask each other.
- **It stays on private routes.** This computer and Tailscale work as they are. The local network and Koko's relays need a second switch in the same settings.

The clipboard is shared only when you choose **Paste on** or **Copy from** in the viewer.

| Controlled computer | What it needs |
| :--- | :--- |
| macOS 13 or newer | Screen Recording, and Accessibility to use the mouse and keyboard. Settings opens both. |
| Windows 10 or newer | Nothing. Koko can't see or answer the lock screen or an administrator prompt. |
| Linux with X11 | Nothing. Wayland does not let Koko do this yet. |

Someone who controls the screen can do anything you can do there, including approve what an agent asks for. Allow only devices you hold yourself.

### Use a tunnel or an existing HTTPS proxy

For an SSH tunnel, leave the daemon on the remote host’s loopback interface and forward a local port from your desktop.

```sh
ssh -N -L 14173:127.0.0.1:4173 user@your-vps
```

Use `http://127.0.0.1:14173` for that desktop and the code issued by the daemon. A phone needs a route it can reach from its own network. If an HTTPS proxy already exists, pass its URL using `kokod --advertise-url https://koko.example.com --pair`. That advertises the address. TLS termination and forwarding stay with the proxy configuration.

For examples of host identity, proxy behavior, and relay diagnostics, see [network implementation and measurements](crates/koko-daemon/src/network/README.md).
