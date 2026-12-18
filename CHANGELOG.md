# Versions and what shipped

### Stable 0.3.3 · 2026-12-19

Dock, terminal, icon, model-picker and transcript desktop polish, mobile attachment paging, file sorting and quote-chip persistence, queue pause and fork, Claude usage and Codex account-switch fixes, and permission, steering, loop and compaction reliability across 17 frozen updates.

- [feat(dock): share the right panel width across threads](https://github.com/efrizalde/koko/pull/1132)
- [feat(attachments): page through a message's attachments in the preview](https://github.com/efrizalde/koko/pull/1133)
- [feat(queue): pause a single queued follow-up](https://github.com/efrizalde/koko/pull/1134)
- [fix(permission): refuse Auto on CLI versions that cannot honor it](https://github.com/efrizalde/koko/pull/1135)
- [feat(fork): fork from the last reply with /fork](https://github.com/efrizalde/koko/pull/1142)
- [feat(terminal): expose visible output to screen readers](https://github.com/efrizalde/koko/pull/1143)
- [feat(icons): default to Line, rename Current and add an animation switch](https://github.com/efrizalde/koko/pull/1144)
- [feat(files): sort by name, size or recent with row meta](https://github.com/efrizalde/koko/pull/1145)
- [fix(claude): show Claude limit reset times again, and Claude's own wording when unreadable](https://github.com/efrizalde/koko/pull/1146)
- [feat(model-picker): tag the default model and compact model comparison](https://github.com/efrizalde/koko/pull/1147)
- [fix(codex): keep account switches moving while background tasks run](https://github.com/efrizalde/koko/pull/1148)
- [fix(composer): align compact tray Stop all button with section label](https://github.com/efrizalde/koko/pull/1149)
- [Keep unsent quote chips and their comments across app restarts](https://github.com/efrizalde/koko/pull/1150)
- [feat(transcript): draw thread events as wavy lines between turns](https://github.com/efrizalde/koko/pull/1151)
- [feat(orchestrator): stop a turn that loops on repeated tool calls](https://github.com/efrizalde/koko/pull/1152)
- [Enable mid-turn steering for Antigravity](https://github.com/efrizalde/koko/pull/1157)
- [feat(compaction): break out of compactions that do not shrink the context](https://github.com/efrizalde/koko/pull/1158)

### Stable 0.3.2 · 2026-12-18

Icon colour and downloaded-pack fixes, composer and image-viewer polish, rail usage redesign, update safety, mobile full-screen visuals, and privacy masking across 8 frozen updates.

- [fix(composer): outline the Attached and Flat styles](https://github.com/efrizalde/koko/pull/1123)
- [fix(icons): restore packaged artwork and downloaded icon sets](https://github.com/efrizalde/koko/pull/1124)
- [fix(composer): keep the context account picker open on pointer leave](https://github.com/efrizalde/koko/pull/1125)
- [feat(usage): redesign the rail usage card around what is left](https://github.com/efrizalde/koko/pull/1126)
- [Preserve running tasks across verified updates and suppress stale crash dialogs](https://github.com/efrizalde/koko/pull/1127)
- [fix(image-viewer): zoom across the whole window and open every image whole](https://github.com/efrizalde/koko/pull/1128)
- [feat(visual): expand an inline visual to full screen](https://github.com/efrizalde/koko/pull/1129)
- [feat(privacy): mask sensitive details while sharing or recording](https://github.com/efrizalde/koko/pull/1130)

### Stable 0.3.1 · 2026-12-18

Pickable animated icon sets with downloadable packs on desktop and mobile, smoother composer and transcript, safety and reliability fixes, and 31 frozen updates.

- [fix(tools): render Koko tool results](https://github.com/efrizalde/koko/pull/1061)
- [Smooth composer, menu and dialog dismissal](https://github.com/efrizalde/koko/pull/1078)
- [fix(transcript): reduce flicker when scrolling long chats](https://github.com/efrizalde/koko/pull/1079)
- [docs(security): record the credential lending policy](https://github.com/efrizalde/koko/pull/1086)
- [feat(icons): pickable Anime, Kawaii, Kubai and Current icon sets](https://github.com/efrizalde/koko/pull/1087)
- [fix(machines): carry the relay member token on the identity check](https://github.com/efrizalde/koko/pull/1088)
- [fix(composer): hold every pasted key, not just the first](https://github.com/efrizalde/koko/pull/1089)
- [feat(claude): show safeguard model switches and restore the selected model](https://github.com/efrizalde/koko/pull/1090)
- [feat(icons): pickable Anime, Kawaii, Kubai and Current icon sets](https://github.com/efrizalde/koko/pull/1091)
- [fix(draft): late defaults fill only unchosen new-chat fields](https://github.com/efrizalde/koko/pull/1092)
- [fix(composer): a modified Tab must not accept a completion item](https://github.com/efrizalde/koko/pull/1093)
- [fix(terminal): strip charset-designation escapes whole from cleaned text](https://github.com/efrizalde/koko/pull/1094)
- [feat(permissions): allow canceling pending mid-turn permission changes](https://github.com/efrizalde/koko/pull/1095)
- [fix(lists): keep vertical scrolling from opening swipe actions on Android](https://github.com/efrizalde/koko/pull/1096)
- [fix(git): commit an overlapping status refresh when the newer one fails](https://github.com/efrizalde/koko/pull/1097)
- [fix(composer): refuse an empty image at attach time](https://github.com/efrizalde/koko/pull/1098)
- [fix(usage): never run the usage probe while a login is due for refresh](https://github.com/efrizalde/koko/pull/1099)
- [feat(icons): downloadable icon packs with six predownloaded sets](https://github.com/efrizalde/koko/pull/1100)
- [feat(icons): downloadable icon packs with six predownloaded sets](https://github.com/efrizalde/koko/pull/1101)
- [Mobile: archiving from a stale list must not hide an unseen reply](https://github.com/efrizalde/koko/pull/1102)
- [fix(usage): never start Claude Code /usage while its login is due for refresh](https://github.com/efrizalde/koko/pull/1103)
- [fix(settings): set aside an unreadable agent account record instead of refusing the whole file](https://github.com/efrizalde/koko/pull/1104)
- [fix(sessions): recover a thread whose history holds an image the provider can't read](https://github.com/efrizalde/koko/pull/1105)
- [feat(mcp-gateway): run browser servers once per thread so chats never share a browser](https://github.com/efrizalde/koko/pull/1106)
- [fix(checkpoints): start a turn without its baseline when the snapshot runs past its budget](https://github.com/efrizalde/koko/pull/1107)
- [feat(computer): ignore answers to a computer use consent card for its first 750 ms](https://github.com/efrizalde/koko/pull/1108)
- [feat(safety): confirm catastrophic recursive deletes even in Full access](https://github.com/efrizalde/koko/pull/1109)
- [feat(release): gate publishing on branch, tag and environment protections](https://github.com/efrizalde/koko/pull/1110)
- [fix(transcript): use the copy glyph on code blocks](https://github.com/efrizalde/koko/pull/1112)
- [fix(chat): prevent message action overlap and reuse the Codex writer](https://github.com/efrizalde/koko/pull/1113)
- [feat(release): add Developer ID signing and notarization scripts](https://github.com/efrizalde/koko/pull/1120)

### Stable 0.3.0 · 2026-12-18

Unique animated icons across desktop and mobile, compact composer layouts with a legacy style, multi-folder projects end to end, and 39 frozen updates.

- [feat(projects): add folders anywhere on the machine to a project (#997, slice 1)](https://github.com/efrizalde/koko/pull/1011)
- [feat(dock): copy selected spreadsheet preview cells](https://github.com/efrizalde/koko/pull/1015)
- [feat(queue): pause queued follow-ups on stop, failure, or usage limit](https://github.com/efrizalde/koko/pull/1016)
- [Hold unfinished streaming lines as plain text](https://github.com/efrizalde/koko/pull/1017)
- [Browse commit history as a branch graph with search](https://github.com/efrizalde/koko/pull/1018)
- [feat(composer): keep pasted text, images and files inline as compact chips](https://github.com/efrizalde/koko/pull/1019)
- [fix(editor): keep held-save edges from abandoning drafts](https://github.com/efrizalde/koko/pull/1020)
- [feat(switch): lapse an armed harness switch when the thread closes](https://github.com/efrizalde/koko/pull/1021)
- [feat(helper): bound first-title wait and key refused config by CLI version](https://github.com/efrizalde/koko/pull/1023)
- [Starter templates and a sessions choice on delete, on mobile](https://github.com/efrizalde/koko/pull/1024)
- [feat(update): drain the local daemon before installing](https://github.com/efrizalde/koko/pull/1025)
- [perf(gpuix): stop stringifying the drafts twice on every typing pause](https://github.com/efrizalde/koko/pull/1026)
- [feat(threads): give agents a project's additional folders with enforced access](https://github.com/efrizalde/koko/pull/1027)
- [feat(dock): word-level changes toggle in the review display](https://github.com/efrizalde/koko/pull/1028)
- [Diagram zoom: 50–300% of fit, percentage resets, separate full-screen zoom](https://github.com/efrizalde/koko/pull/1029)
- [fix(home): keep Home through the reconnect grace](https://github.com/efrizalde/koko/pull/1030)
- [fix(provider): overlapping releases must not clear each other's barrier](https://github.com/efrizalde/koko/pull/1031)
- [feat(projects): reach a project’s folders from files, search, terminals and new chats](https://github.com/efrizalde/koko/pull/1032)
- [feat(mentions): mention hint on the row, mentions lead triage lists](https://github.com/efrizalde/koko/pull/1033)
- [fix(archive): keep snoozed child threads active when archiving a parent](https://github.com/efrizalde/koko/pull/1034)
- [feat(git): give worktree chats their own worktree of each Git folder and scope Git to one folder](https://github.com/efrizalde/koko/pull/1035)
- [fix(provider): refuse duplicate driver registration](https://github.com/efrizalde/koko/pull/1036)
- [fix(schedules): commit permission-block pause atomically](https://github.com/efrizalde/koko/pull/1037)
- [feat(projects): manage project folders from the command line and document them](https://github.com/efrizalde/koko/pull/1038)
- [fix(menu): keep submenu rows opaque over the parent picker](https://github.com/efrizalde/koko/pull/1040)
- [feat(drivers): name the exact install command when a harness is missing](https://github.com/efrizalde/koko/pull/1041)
- [docs(pi-antigravity): document the Pi contract and Antigravity parity bar](https://github.com/efrizalde/koko/pull/1042)
- [feat(composer): step reasoning effort with Control+Shift+comma and period](https://github.com/efrizalde/koko/pull/1052)
- [feat(providers): seed the provider catalog on cold start](https://github.com/efrizalde/koko/pull/1053)
- [Ask before replacing an ordinary folder on skill or plugin import](https://github.com/efrizalde/koko/pull/1054)
- [fix(keep-awake): hold awake while awaited background work outlives its turn](https://github.com/efrizalde/koko/pull/1055)
- [feat(model-picker): explain unknown, fixed, and absent effort tiers](https://github.com/efrizalde/koko/pull/1056)
- [fix(schedules): answer remote run-now on accept, timeout reads as outcome unknown](https://github.com/efrizalde/koko/pull/1057)
- [feat(worktrees): stream real creation progress to the creating surface](https://github.com/efrizalde/koko/pull/1058)
- [feat(composer): hold a new chat in the app when its attachments are too large to queue](https://github.com/efrizalde/koko/pull/1059)
- [fix(schedules): show the late note in past-run history](https://github.com/efrizalde/koko/pull/1060)
- [feat(icons): unique glyphs and glyph-level press motion](https://github.com/efrizalde/koko/pull/1062)
- [feat(icons): unique glyph shape per distinct action](https://github.com/efrizalde/koko/pull/1066)
- [feat(composer): add compact chat layouts and a legacy style](https://github.com/efrizalde/koko/pull/1067)

### Stable 0.2.10 · 2026-12-17

Re-opening the open thread returns focus to it, project disclosures stay stable with limits separated from usage, the machines panel reserves its layout and keeps last-good member state, and a keyboard toggle for thread read and unread can be assigned. Plan turns ask once for read-only inspection, stopping shows one pending state for every stop path, triple-click copy in the Markdown preview leaves the next block behind, downward touchpad gestures stay vertical in Changes, inline Markdown images render in prose, wiki links resolve in Markdown file previews, a suggested terminal command inserts at the prompt without running, display math typesets nested in quotes and lists, every skill opens on its own page, file tabs show saving, reloading, and saved state, and bare absolute paths link in reply prose. Legacy-encoded text files decode in the file pane and keep their encoding on save. On mobile, schedules name the keeper zone before the list loads and folded large pastes stash with the draft. Rendering, streaming, search, and Windows stability improve, the edited files card virtualizes without scroll hover layout thrashing, and Windows chat frame pacing, transcript stability, skill pages, and language stats get faster. Underneath, crash-looping stdio MCP servers back off instead of respawning and servers referencing unset variables are left out, project icons are found in static and lib assets, every HTTP route is classified by how it authenticates, silent client connections are reaped by an independent watchdog, provider warnings about lost session data surface, a custom TEMP is preserved on Windows startup instead of a blank TMP, superseded schedule failures stop counting as current errors, a vanished remote session settles once and honestly, a stalled worktree checkout retries once without the low-speed limit, held input is kept when login recovery cannot continue, unrecognized ACP and Antigravity events are captured in diagnostics, a terminal fallback report covers the app not starting, ACP starts that stall before the agent is ready fail, provider event-pump health surfaces in diagnostics, Codex avoids full history hydration on paginated threads, and CI selects the mobile job for mobile changes.

- [Return focus when re-opening the open thread](https://github.com/efrizalde/koko/pull/962)
- [Back off crash-looping stdio MCP servers instead of respawning](https://github.com/efrizalde/koko/pull/963)
- [Find project icons in static and lib assets](https://github.com/efrizalde/koko/pull/965)
- [Classify every HTTP route by how it authenticates](https://github.com/efrizalde/koko/pull/966)
- [Reap silent client connections with an independent watchdog](https://github.com/efrizalde/koko/pull/967)
- [Surface provider warnings about lost session data](https://github.com/efrizalde/koko/pull/968)
- [Preserve a custom TEMP on Windows startup instead of a blank TMP](https://github.com/efrizalde/koko/pull/969)
- [Stabilize project disclosures and separate limits from usage](https://github.com/efrizalde/koko/pull/970)
- [Reserve machines panel layout and keep last-good member state](https://github.com/efrizalde/koko/pull/971)
- [Stop counting superseded schedule failures as current errors](https://github.com/efrizalde/koko/pull/972)
- [Settle a vanished remote session once, honestly](https://github.com/efrizalde/koko/pull/973)
- [Ask once for read-only inspection in Plan turns](https://github.com/efrizalde/koko/pull/974)
- [Leave out MCP servers referencing unset variables](https://github.com/efrizalde/koko/pull/976)
- [Retry a stalled worktree checkout once without the low-speed limit](https://github.com/efrizalde/koko/pull/977)
- [Name the schedule keeper zone before its list loads on mobile](https://github.com/efrizalde/koko/pull/979)
- [One pending stopping state for every stop path](https://github.com/efrizalde/koko/pull/980)
- [Triple-click copy in the Markdown preview leaves the next block behind](https://github.com/efrizalde/koko/pull/981)
- [Keep downward touchpad gestures vertical in Changes](https://github.com/efrizalde/koko/pull/982)
- [Stash folded large pastes with the mobile draft](https://github.com/efrizalde/koko/pull/983)
- [Render inline Markdown images in prose](https://github.com/efrizalde/koko/pull/984)
- [Assignable toggle for thread read and unread](https://github.com/efrizalde/koko/pull/985)
- [Resolve wiki links in Markdown file previews](https://github.com/efrizalde/koko/pull/994)
- [Insert a suggested terminal command at the prompt without running it](https://github.com/efrizalde/koko/pull/995)
- [Avoid full history hydration on paginated Codex threads](https://github.com/efrizalde/koko/pull/996)
- [Typeset display math nested in quotes and lists](https://github.com/efrizalde/koko/pull/998)
- [Keep held input when login recovery cannot continue](https://github.com/efrizalde/koko/pull/999)
- [Capture unrecognized ACP and Antigravity events in diagnostics](https://github.com/efrizalde/koko/pull/1001)
- [Terminal fallback report when the app will not start](https://github.com/efrizalde/koko/pull/1002)
- [Fail ACP starts that stall before the agent is ready](https://github.com/efrizalde/koko/pull/1003)
- [Surface provider event-pump health in diagnostics](https://github.com/efrizalde/koko/pull/1004)
- [Open every skill on its own page](https://github.com/efrizalde/koko/pull/1005)
- [Decode legacy-encoded text files and preserve encoding on save](https://github.com/efrizalde/koko/pull/1006)
- [Select the mobile CI job for mobile changes](https://github.com/efrizalde/koko/pull/1007)
- [Show saving, reloading, and saved state on file tabs](https://github.com/efrizalde/koko/pull/1008)
- [Phase 1 rendering, streaming, search, and Windows stability improvements](https://github.com/efrizalde/koko/pull/1010)
- [Link bare absolute paths in reply prose](https://github.com/efrizalde/koko/pull/1012)
- [Virtualize the edited files card and eliminate scroll hover layout thrashing](https://github.com/efrizalde/koko/pull/1013)
- [Windows chat frame pacing, transcript stability, skill pages, and language stats](https://github.com/efrizalde/koko/pull/1014)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.10)

### Stable 0.2.9 · 2026-12-17

Steer now reports what it actually did, palette thread results filter by machine, the Projects header can mark all as read, and settings can find a shortcut by pressing its chord. A failed rename keeps the typed name open for retry, a single-choice question can carry an option plus a note, each question opens at the top of its body, the focus ring stays visible on accent-filled controls, pasted links survive plain text with list markers, the PR card drops its redundant Open button, context menus cap at the window width, files open in a new kept tab from the tree menu, and collapsed code shows its hidden line count. Command chips show PowerShell pipeline receivers, search highlights never split a grapheme cluster, late subagent reports open as their own response, and retry warnings merge with recovered reconnects cleared. On mobile, confirmed archive and restore update the startup cache at once, leaving the app no longer pauses a queued message, and away machines stop claiming retry or sync. Underneath, a project id that matches no project is refused, a revoked device stops retrying and drops its key while staying visible, the Mermaid worker is embedded in desktop builds, deleted threads stay deleted, backslash traversal is rejected at the landing resolver, late results stay scoped to their thread, draft, and account, confirmed moves survive stale list reads, device-session HTTP requests hold until sign-in completes, and the session endpoint refuses browser origins and non-loopback peers. Concurrent approval answers settle once with credential detail redacted, and the MCP gateway cancels timed-out requests, ends HTTP sessions with DELETE while capping bodies as they stream, and re-initializes an expired HTTP session once.

- [Report what steer now actually did](https://github.com/efrizalde/koko/pull/927)
- [Show PowerShell pipeline receivers in command chips](https://github.com/efrizalde/koko/pull/928)
- [Filter thread results by machine in the palette](https://github.com/efrizalde/koko/pull/929)
- [Refuse a project id that matches no project](https://github.com/efrizalde/koko/pull/930)
- [Mark all as read from the desktop Projects header](https://github.com/efrizalde/koko/pull/931)
- [Find a shortcut by pressing its chord](https://github.com/efrizalde/koko/pull/932)
- [Keep the typed name open for retry after a failed save](https://github.com/efrizalde/koko/pull/933)
- [Let a single-choice question carry an option plus a note](https://github.com/efrizalde/koko/pull/934)
- [Keep the focus ring visible on accent-filled controls](https://github.com/efrizalde/koko/pull/935)
- [Restore pasted links when the plain text carries list markers](https://github.com/efrizalde/koko/pull/936)
- [Remove the redundant Open button from the PR card](https://github.com/efrizalde/koko/pull/937)
- [Open each question at the top of its body](https://github.com/efrizalde/koko/pull/939)
- [A revoked device stops retrying, drops its key, and stays visible](https://github.com/efrizalde/koko/pull/940)
- [Embed the Mermaid worker in desktop builds](https://github.com/efrizalde/koko/pull/941)
- [Deleted threads stay deleted and released requests stop needing attention](https://github.com/efrizalde/koko/pull/942)
- [Confirmed archive and restore update the startup cache at once](https://github.com/efrizalde/koko/pull/943)
- [Add the redundancy-aware design judgment principle](https://github.com/efrizalde/koko/pull/945)
- [Reject backslash traversal at the landing resolver](https://github.com/efrizalde/koko/pull/946)
- [Scope late results to their thread, draft, and account](https://github.com/efrizalde/koko/pull/947)
- [Leaving the app no longer pauses a queued message](https://github.com/efrizalde/koko/pull/948)
- [Open a file in a new kept tab from the tree menu](https://github.com/efrizalde/koko/pull/949)
- [Stop claiming retry or sync for away machines](https://github.com/efrizalde/koko/pull/950)
- [Search highlights never split a grapheme cluster](https://github.com/efrizalde/koko/pull/951)
- [Cap context menus at the window width](https://github.com/efrizalde/koko/pull/952)
- [Hold device-session HTTP requests until sign-in completes](https://github.com/efrizalde/koko/pull/953)
- [Keep confirmed moves over stale list reads](https://github.com/efrizalde/koko/pull/954)
- [Refuse browser origins and non-loopback peers at the session endpoint](https://github.com/efrizalde/koko/pull/955)
- [Open late subagent reports as their own response](https://github.com/efrizalde/koko/pull/956)
- [Cancel a timed-out MCP gateway request and free its pending entry](https://github.com/efrizalde/koko/pull/957)
- [Merge retry warnings and clear recovered reconnects](https://github.com/efrizalde/koko/pull/958)
- [Settle concurrent approval answers once and redact credential detail](https://github.com/efrizalde/koko/pull/959)
- [End MCP gateway HTTP sessions with DELETE and cap bodies while streaming](https://github.com/efrizalde/koko/pull/960)
- [Re-initialize an expired MCP gateway HTTP session once](https://github.com/efrizalde/koko/pull/961)
- [Show hidden line counts below collapsed code](https://github.com/efrizalde/koko/pull/964)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.9)

### Stable 0.2.8 · 2026-12-17

Desktop settings search now lands on the exact control, value rows show a quiet customized marker with restore-default, and the message column can run wide with a slider that previews live. Previous-turn and next-turn shortcuts are bindable, a placeholder holds a diagram's place while it renders, copying stops at the selected paragraph's block boundary, and files dropped on a draft row attach to that draft. The sidebar names the subfolder project on its rows and shows a cut-off project name in full on hover, an empty branch list offers refresh, commit references link only when they stand alone, and an image saved again at the same path shows in its tile. Mobile schedules update live with optimistic pause and failure reasons, pinned favorite models show across agents and accounts, the archive confirmation names the thread, the account menu shows identity and sign-in state, capped scrollers dissolve at cut edges, and a limit shows one card with recovery time and choices. Underneath, the MCP gateway refuses case-variant headers and caps header values, refreshes cached tools when a server announces a change, and restarts a server on next use when its secret rotates. A repository folder cools down after a scan timeout, an agent installed after the daemon started is found on Windows, an identity probe never runs a login that can redeem, and a send waiting on an agent update can outwait the daemon bound.

- [Show an image saved again at the same path in its tile](https://github.com/efrizalde/koko/pull/848)
- [Let a send waiting on an agent update outwait the daemon bound](https://github.com/efrizalde/koko/pull/871)
- [Refuse case-variant MCP gateway headers and cap header values](https://github.com/efrizalde/koko/pull/872)
- [Refresh cached MCP tools when a server announces a change](https://github.com/efrizalde/koko/pull/873)
- [Mobile schedules with live updates, optimistic pause, and failure reasons](https://github.com/efrizalde/koko/pull/874)
- [Show pinned favorite models across agents and accounts on mobile](https://github.com/efrizalde/koko/pull/875)
- [Link commit references only when they stand alone](https://github.com/efrizalde/koko/pull/876)
- [Name the thread in the mobile archive confirmation](https://github.com/efrizalde/koko/pull/877)
- [Offer refresh for an empty branch list in the composer](https://github.com/efrizalde/koko/pull/878)
- [Show a cut-off project name in full on hover](https://github.com/efrizalde/koko/pull/879)
- [Name the subfolder project on its sidebar rows](https://github.com/efrizalde/koko/pull/880)
- [Attach files dropped on a draft row](https://github.com/efrizalde/koko/pull/881)
- [Copy only the selected paragraph at a block boundary](https://github.com/efrizalde/koko/pull/882)
- [Show a placeholder while a diagram renders](https://github.com/efrizalde/koko/pull/884)
- [Bindable previous-turn and next-turn shortcuts](https://github.com/efrizalde/koko/pull/885)
- [Customized marker and restore-default on settings value rows](https://github.com/efrizalde/koko/pull/886)
- [Find an agent installed after the daemon started on Windows](https://github.com/efrizalde/koko/pull/887)
- [Identity probe never runs a login that can redeem](https://github.com/efrizalde/koko/pull/888)
- [Cool down a repository folder after a scan timeout](https://github.com/efrizalde/koko/pull/889)
- [Rotating an MCP secret restarts its server on next use](https://github.com/efrizalde/koko/pull/890)
- [Mobile account menu shows identity and sign-in state](https://github.com/efrizalde/koko/pull/891)
- [Capped mobile scrollers dissolve at cut edges](https://github.com/efrizalde/koko/pull/892)
- [Settings search lands on the exact control](https://github.com/efrizalde/koko/pull/893)
- [Message column width with live preview](https://github.com/efrizalde/koko/pull/894)
- [One mobile limit card, with recovery time and choices](https://github.com/efrizalde/koko/pull/895)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.8)

### Stable 0.2.7 · 2026-12-16

Approving a plan in the same turn now lets that turn implement it, schedule proposals can be reviewed and edited in chat, and schedules can be created, edited, and deleted from the phone, with late runs saying when they were due and how late they ran. Mobile gains a reorderable bottom bar with hidden and overflow sections, warmer thread opens that start on finger-down, optimistic pin and archive with rollback, a transcript that holds still while a send settles, queued follow-ups held while edited, and a two-pane split derived from widths that fit. Desktop sorts a thread's linked pull requests, can hide empty projects behind a default-off toggle, keeps concurrent running threads in stable sidebar order, rings the keyboard-highlighted palette row in the focus colour, keeps table checkbox states when copying, keeps long command output inside its card, ignores cancelled checks from superseded workflow runs, and adds Light background sync for other computers, pausing terminal polling only when every connected client is hidden. Underneath, cancelled worktree creation leaves no duplicate or orphan, a hung checkout times out with its process tree stopped, provider credentials stay out of MCP gateway stdio environments, a server's stderr stays out of the agent and the journal, stale mention searches cancel with directory listings cached, compaction scales keep-recent down on small context windows, and a steer naming an ended turn is refused. Search matches accents stored as combining marks without matching part of a character, Escape in the composer stops the running turn when nothing else claims it, PowerShell background labels read clearly across providers, a retried message supersedes its intervening errors, rows and tool calls a dead host left running are ended, timeouts and grace count in awake time only, only confirmed revocation removes a device, and a real .cmd MCP server is tested through cmd.exe on Windows.

- [Test a real .cmd MCP server through cmd.exe on Windows](https://github.com/efrizalde/koko/pull/791)
- [Show readable PowerShell background labels across providers](https://github.com/efrizalde/koko/pull/795)
- [Find matches accents stored as combining marks, without matching part of a character](https://github.com/efrizalde/koko/pull/796)
- [Say when a late scheduled run was due and how late it ran](https://github.com/efrizalde/koko/pull/797)
- [Supersede a retried message and its intervening errors in the transcript](https://github.com/efrizalde/koko/pull/798)
- [End subagent rows and tool calls a dead host left running](https://github.com/efrizalde/koko/pull/799)
- [Cancelled worktree creation leaves no duplicate or orphan thread](https://github.com/efrizalde/koko/pull/800)
- [Count timeouts and grace in awake time only](https://github.com/efrizalde/koko/pull/801)
- [Escape in the composer stops the running turn when nothing else claims it](https://github.com/efrizalde/koko/pull/802)
- [Sort the pull requests linked to a thread on desktop](https://github.com/efrizalde/koko/pull/805)
- [Hide empty projects behind a default-off toggle in the desktop sidebar](https://github.com/efrizalde/koko/pull/806)
- [Reorder, hide and overflow phone sections in the mobile bottom bar](https://github.com/efrizalde/koko/pull/807)
- [Ring the keyboard-highlighted palette row in the focus colour](https://github.com/efrizalde/koko/pull/808)
- [Only confirmed revocation removes a device](https://github.com/efrizalde/koko/pull/809)
- [Keep concurrent running threads in stable sidebar order](https://github.com/efrizalde/koko/pull/810)
- [Create, edit, and delete schedules from the phone](https://github.com/efrizalde/koko/pull/811)
- [Ignore cancelled checks from superseded workflow runs](https://github.com/efrizalde/koko/pull/812)
- [Warm likely threads on mobile and start on finger-down](https://github.com/efrizalde/koko/pull/813)
- [Refuse a steer that names an ended turn](https://github.com/efrizalde/koko/pull/814)
- [Mobile pin and archive show at once, and roll back if the machine refuses](https://github.com/efrizalde/koko/pull/815)
- [Time out a hung worktree checkout and stop its process tree](https://github.com/efrizalde/koko/pull/816)
- [Keep provider credentials out of MCP gateway stdio server environments](https://github.com/efrizalde/koko/pull/817)
- [Hold a queued follow-up on mobile while it is edited](https://github.com/efrizalde/koko/pull/818)
- [Hold the mobile transcript still while a send settles](https://github.com/efrizalde/koko/pull/819)
- [Approving a plan in-turn lets the same turn implement it](https://github.com/efrizalde/koko/pull/820)
- [Keep checkbox states when copying a table on desktop](https://github.com/efrizalde/koko/pull/821)
- [Keep a server's stderr out of the agent and the journal](https://github.com/efrizalde/koko/pull/822)
- [Derive the mobile two-pane split from widths that fit](https://github.com/efrizalde/koko/pull/823)
- [Add Light background sync for other computers on desktop](https://github.com/efrizalde/koko/pull/824)
- [Pause terminal polling only when every connected client is hidden](https://github.com/efrizalde/koko/pull/825)
- [Scale compaction keep-recent down on small context windows](https://github.com/efrizalde/koko/pull/826)
- [Cancel stale mention searches and cache directory listings](https://github.com/efrizalde/koko/pull/827)
- [Settle a scheduled run whose reply finishes before launch is recorded](https://github.com/efrizalde/koko/pull/828)
- [Keep long command output inside its card on desktop](https://github.com/efrizalde/koko/pull/846)
- [Review and edit schedule proposals in chat on desktop](https://github.com/efrizalde/koko/pull/847)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.7)

### Stable 0.2.6 · 2026-12-16

Background compaction now uses the agent's own where it has one instead of always paying for a second copy, and thread-open side-state reads are indexed so opening a thread stops walking its whole history. Mobile honors Increase Contrast and keeps menus opaque under Reduce Transparency, a thread restored by archive Undo returns to its old list place, each machine's agent catalog stays on the phone, holding the camera shutter records video with sound, and pending questions open as a half-sheet above the composer. Dictated text is spaced around guillemets and German quotes, right-to-left names keep their opening words when truncated, and well-known text files preview even when the platform reports no text type. Desktop chat speeds up tool previews and long work histories, and opening a search hit jumps to the matched message. Worktrees remember their base branch per project and start from its latest commit, running threads rise in recent order on live progress, an MCP server stopped during its start is no longer registered, and the update toast offers Download, Remind me tomorrow, and Install and restart.

- [Use the agents' own background compaction where they have it](https://github.com/efrizalde/koko/pull/724)
- [Index the thread-open side-state reads](https://github.com/efrizalde/koko/pull/725)
- [Honor Increase Contrast and keep menus opaque under Reduce Transparency on mobile](https://github.com/efrizalde/koko/pull/750)
- [Keep a restored thread in its old list place on mobile](https://github.com/efrizalde/koko/pull/751)
- [Space dictated text around guillemets and German quotes](https://github.com/efrizalde/koko/pull/752)
- [Keep each machine's agent catalog on the phone](https://github.com/efrizalde/koko/pull/753)
- [Speed up tool previews and long work histories on desktop](https://github.com/efrizalde/koko/pull/754)
- [Opening a search hit jumps to the matched message on desktop](https://github.com/efrizalde/koko/pull/755)
- [Right-to-left names keep their opening words when truncated](https://github.com/efrizalde/koko/pull/756)
- [Preview well-known text files that platforms report without a text type](https://github.com/efrizalde/koko/pull/757)
- [Remember the worktree base branch per project and start from its latest commit](https://github.com/efrizalde/koko/pull/758)
- [Hold the camera shutter to record video with sound on mobile](https://github.com/efrizalde/koko/pull/759)
- [Raise running threads in recent order on live progress](https://github.com/efrizalde/koko/pull/760)
- [Do not register an MCP server stopped during its start](https://github.com/efrizalde/koko/pull/761)
- [Pending questions open as a half-sheet above the composer on mobile](https://github.com/efrizalde/koko/pull/762)
- [Update toast offers Download, Remind me tomorrow, and Install and restart](https://github.com/efrizalde/koko/pull/763)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.6)

### Stable 0.2.5 · 2026-12-15

Finished child threads now archive with their parent, MCP servers can be set up once in a gateway and scoped to threads, and agents can propose schedules that run only after approval. Manual settling is recorded in the daemon, one prompt can run on several models in parallel, side chats start read-only with a promote path, and threads can be snoozed until later with Undo for sidebar actions. Silent ACP turns fail for every agent under a configurable bound, math formulas render in replies and Markdown previews, and Plan and Debug interaction modes sit orthogonal to permission mode. The Markdown dialect remainders land on mobile and desktop, dictation gains a shared core behind a user-chosen destination gate, and settings recovery is offered when the daemon rejects settings.json. A turn recovers once when the login token expires, tables and SVG files preview safely in the file pane, and mobile gains thumbnail tiles with an attachment budget, diff palette and whitespace settings, large-paste folding, prompt stash, transcript density, and citation chips. Schedules auto-pause after unattended permission blocks, steer into a running turn when safe, settle no-reply checks quietly, and list across machines on mobile. Startup overlaps daemon setup and resumes unchanged cached chats, follow-up sends stop scanning whole thread history, and full thread history search arrives with results, dates and paging. Releases gain per-platform SBOMs with an integrity manifest, and a long tail of fixes covers clipboard on Windows, memory-pressure warnings, rewound replies, oversized requests, and pairing invitations.

- [Archive finished child threads with their parent](https://github.com/efrizalde/koko/pull/662)
- [MCP gateway: set up MCP servers once and scope them to threads](https://github.com/efrizalde/koko/pull/674)
- [Agents propose schedules that run only after approval](https://github.com/efrizalde/koko/pull/698)
- [Record manual settling in the daemon](https://github.com/efrizalde/koko/pull/647)
- [Run one prompt on several models in parallel](https://github.com/efrizalde/koko/pull/632)
- [Start side chats read-only and add promote](https://github.com/efrizalde/koko/pull/631)
- [Snooze threads until later, with Undo for sidebar actions](https://github.com/efrizalde/koko/pull/630)
- [Fail silent ACP turns for every agent, with a configurable bound](https://github.com/efrizalde/koko/pull/619)
- [Render math formulas in replies and Markdown previews on mobile](https://github.com/efrizalde/koko/pull/620)
- [Plan and Debug interaction modes, orthogonal to permission mode](https://github.com/efrizalde/koko/pull/622)
- [Finish the Markdown dialect remainders on mobile and desktop](https://github.com/efrizalde/koko/pull/624)
- [Shared dictation core with a user-chosen destination gate](https://github.com/efrizalde/koko/pull/625)
- [Offer settings recovery when the daemon rejects settings.json](https://github.com/efrizalde/koko/pull/621)
- [Recover a turn once when the login token expires](https://github.com/efrizalde/koko/pull/626)
- [Preview tables and SVG files safely in the file pane](https://github.com/efrizalde/koko/pull/627)
- [Load thumbnails in tiles and show the attachment budget on mobile](https://github.com/efrizalde/koko/pull/623)
- [Honor diff palette and whitespace settings on mobile](https://github.com/efrizalde/koko/pull/628)
- [Fold very large pastes into a chip in the mobile composer](https://github.com/efrizalde/koko/pull/629)
- [Sync manual unread marks across clients](https://github.com/efrizalde/koko/pull/633)
- [Mobile prompt stash and the finished recall walk](https://github.com/efrizalde/koko/pull/634)
- [Transcript density setting on mobile](https://github.com/efrizalde/koko/pull/635)
- [Settings keyboard recorder for bindable commands](https://github.com/efrizalde/koko/pull/636)
- [Quote long-pressed messages as citation chips on mobile](https://github.com/efrizalde/koko/pull/637)
- [Pick elements from the chrome into the composer](https://github.com/efrizalde/koko/pull/639)
- [Make task lists editable in Markdown file previews](https://github.com/efrizalde/koko/pull/640)
- [Reproducible performance baseline runner](https://github.com/efrizalde/koko/pull/641)
- [Per-platform SBOMs and an integrity manifest for releases](https://github.com/efrizalde/koko/pull/642)
- [Document the forwarded-port fast path and slow-link behavior](https://github.com/efrizalde/koko/pull/643)
- [Enforce per-connection resource budgets on the WebSocket](https://github.com/efrizalde/koko/pull/644)
- [Speed up branch selection and control provider usage tracking](https://github.com/efrizalde/koko/pull/645)
- [Count .NET designer and source-generated C# as generated](https://github.com/efrizalde/koko/pull/646)
- [Extract lender policy into broker/policy](https://github.com/efrizalde/koko/pull/648)
- [Expose row descriptions to assistive tech in menus](https://github.com/efrizalde/koko/pull/663)
- [Version byte-range media serving so a replaced file cannot mix revisions](https://github.com/efrizalde/koko/pull/664)
- [Auto-pause schedules after unattended permission blocks](https://github.com/efrizalde/koko/pull/665)
- [Accept the first message on empty or sparse-only worktree commits](https://github.com/efrizalde/koko/pull/666)
- [Fail ACP turns that make no progress](https://github.com/efrizalde/koko/pull/667)
- [Copy and paste through user32 on Windows instead of PowerShell](https://github.com/efrizalde/koko/pull/668)
- [Overlap daemon setup at startup and resume unchanged cached chats](https://github.com/efrizalde/koko/pull/669)
- [Indexed runtime-task lookup for compaction and worktree checks](https://github.com/efrizalde/koko/pull/670)
- [Never delete cached mobile content on a failed index read](https://github.com/efrizalde/koko/pull/671)
- [Keep fullscreen to the tab laid out in the panel](https://github.com/efrizalde/koko/pull/672)
- [Name usage limits in plain words](https://github.com/efrizalde/koko/pull/673)
- [Stop scanning whole thread history on follow-up sends](https://github.com/efrizalde/koko/pull/675)
- [Remember permanently missing remote resources](https://github.com/efrizalde/koko/pull/676)
- [Receipt model and quota delegation endings exactly once](https://github.com/efrizalde/koko/pull/677)
- [Page trimmed history fully for thread snapshots](https://github.com/efrizalde/koko/pull/678)
- [Rank exact filename matches first and match equivalent Unicode spellings](https://github.com/efrizalde/koko/pull/680)
- [Contain the branch notice tray and wrap long tooltips](https://github.com/efrizalde/koko/pull/681)
- [Settle a no-reply schedule check quietly](https://github.com/efrizalde/koko/pull/682)
- [Seed provider status from the last known cache](https://github.com/efrizalde/koko/pull/683)
- [Shift+Enter adds a newline in the terminal instead of submitting](https://github.com/efrizalde/koko/pull/684)
- [Keep the reply preview on live thread updates](https://github.com/efrizalde/koko/pull/685)
- [Rebuild a provider process whose model catalog is broken](https://github.com/efrizalde/koko/pull/686)
- [A socket delivering frames is alive](https://github.com/efrizalde/koko/pull/687)
- [Warn under OS memory pressure with the largest agents](https://github.com/efrizalde/koko/pull/688)
- [Let a live member stand in while the paired computer is away on mobile](https://github.com/efrizalde/koko/pull/689)
- [Pending next-turn pick survives, shows, and revalidates](https://github.com/efrizalde/koko/pull/690)
- [Accept away sends only after the durable queue write](https://github.com/efrizalde/koko/pull/691)
- [List schedules across machines on mobile, with pause, resume and run now](https://github.com/efrizalde/koko/pull/692)
- [Optionally open a thread at your last message](https://github.com/efrizalde/koko/pull/693)
- [Bring a remote thread terminal back with its machine](https://github.com/efrizalde/koko/pull/694)
- [Steer scheduled runs into a running turn when safe](https://github.com/efrizalde/koko/pull/695)
- [Split environment and worktree rows](https://github.com/efrizalde/koko/pull/696)
- [Validate image bytes before they reach a model](https://github.com/efrizalde/koko/pull/697)
- [Rename a pull request title in place](https://github.com/efrizalde/koko/pull/699)
- [Keep a failed chat prompt, typed text and Retry in place](https://github.com/efrizalde/koko/pull/700)
- [A rewound reply must never return](https://github.com/efrizalde/koko/pull/701)
- [Switch between recently used threads with a hold-to-preview shortcut](https://github.com/efrizalde/koko/pull/702)
- [Search full thread history with results, dates and paging](https://github.com/efrizalde/koko/pull/703)
- [Keep approval timeout and ended causes distinct from declines](https://github.com/efrizalde/koko/pull/704)
- [Explorer opens files and the tree follows the checked-out commit](https://github.com/efrizalde/koko/pull/705)
- [Retry a connection-failed editor save once on reconnect](https://github.com/efrizalde/koko/pull/706)
- [Skip tunnel fake-IP addresses in pairing invitations](https://github.com/efrizalde/koko/pull/707)
- [Continue the thread after a request-too-large rejection](https://github.com/efrizalde/koko/pull/708)
- [Pass updated_at to the mobile archived toast](https://github.com/efrizalde/koko/pull/727)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.5)

### Stable 0.2.4 · 2026-12-15

Side chats now stay separate from main history and sidebar lists, diff lines can be commented on and queued for the composer, and the changes view gains per-file staging, discard, and stash. Terminal commands announce when they finish or fail, a terminal selection can be explained or fixed from the draft, and PowerShell exit codes land in command history. Pull request reviews route by Git host, chat links open in tabs, Tailscale setup is guided by this computer's connection status, and What's new renders GitHub's escaped release notes correctly. Consecutive ACP V1 replies no longer fold into work, ACP event ingress is bounded so a stalled consumer cannot stall protocol reads, and unrecognized provider events are captured as bounded redacted diagnostics. A harness switch can be armed to execute on send with a handoff, Markdown previews gain an outline with heading-depth control, composer tokens inside fenced code stay literal, report screenshots stage in the dialog, and provider event-pump failures are isolated with health, quarantine, and write retry. Folder mentions, thread tags, branch-resume warnings, per-chat folders, send-time note mentions, and untrusted framing for GitHub content round out the composer and sidebar. Schedules gain starter templates, day-and-time wording, finish-relative intervals, and pre-run checks; commit and push split into separate editable actions; and mobile gains pinned-note galleries, attachment mentions, and glyph-led tokens.

- [Keep side chats separate from main history and sidebar lists](https://github.com/efrizalde/koko/pull/610)
- [Comment on diff lines and queue them for the composer](https://github.com/efrizalde/koko/pull/616)
- [Per-file staging, discard, and stash in the changes view](https://github.com/efrizalde/koko/pull/617)
- [Notify when a terminal command finishes or fails](https://github.com/efrizalde/koko/pull/613)
- [Explain or fix a terminal selection from the draft](https://github.com/efrizalde/koko/pull/618)
- [Report PowerShell exit codes in terminal command history](https://github.com/efrizalde/koko/pull/615)
- [Route reviews by Git host and open chat links in tabs](https://github.com/efrizalde/koko/pull/612)
- [Guide Tailscale setup using this computer's connection status](https://github.com/efrizalde/koko/pull/608)
- [Render GitHub's escaped release notes in What's new](https://github.com/efrizalde/koko/pull/607)
- [Keep consecutive ACP V1 replies from folding into work](https://github.com/efrizalde/koko/pull/614)
- [Bound ACP event ingress so a stalled consumer cannot stall reads](https://github.com/efrizalde/koko/pull/609)
- [Capture unrecognized provider events as bounded redacted diagnostics](https://github.com/efrizalde/koko/pull/611)
- [Arm a harness switch that executes on send with a handoff](https://github.com/efrizalde/koko/pull/602)
- [Markdown outline with heading-depth control](https://github.com/efrizalde/koko/pull/603)
- [Keep composer tokens inside fenced code blocks as literal text](https://github.com/efrizalde/koko/pull/604)
- [Stage screenshots in the report dialog](https://github.com/efrizalde/koko/pull/605)
- [Isolate provider event-pump failures with health and quarantine](https://github.com/efrizalde/koko/pull/606)
- [Add folder mentions with a directory picker](https://github.com/efrizalde/koko/pull/589)
- [Thread tags for organizing the sidebar](https://github.com/efrizalde/koko/pull/586)
- [Warn when a send resumes a thread on another branch](https://github.com/efrizalde/koko/pull/588)
- [Give each project-less chat its own folder](https://github.com/efrizalde/koko/pull/585)
- [Read mentioned notes as of send time](https://github.com/efrizalde/koko/pull/584)
- [Frame GitHub content as untrusted data in agent prompts](https://github.com/efrizalde/koko/pull/583)
- [Adopt a remote daemon bound to IPv6 loopback or one address over SSH](https://github.com/efrizalde/koko/pull/587)
- [Starter schedule templates and suggested automations](https://github.com/efrizalde/koko/pull/580)
- [Read day-and-time cron schedule timings in words](https://github.com/efrizalde/koko/pull/567)
- [Finish-relative schedule intervals and bounded parallel runs](https://github.com/efrizalde/koko/pull/579)
- [Gate schedule runs with a pre-run check and run scripts](https://github.com/efrizalde/koko/pull/576)
- [Commit and push as separate, editable actions](https://github.com/efrizalde/koko/pull/578)
- [Drain in-flight work before restart or update](https://github.com/efrizalde/koko/pull/581)
- [Surface helper-model failures instead of dropping generated text](https://github.com/efrizalde/koko/pull/577)
- [Stable terminal command for each provider account](https://github.com/efrizalde/koko/pull/568)
- [Readiness command that verifies daemon identity](https://github.com/efrizalde/koko/pull/566)
- [Staged diff source, compare-base picker, expand-all, copy patch](https://github.com/efrizalde/koko/pull/575)
- [Mute hidden preview pages and bound crash reloads](https://github.com/efrizalde/koko/pull/582)
- [Amber attention dot and padlocks replace the raised hand](https://github.com/efrizalde/koko/pull/570)
- [Name the away machine in the remaining actions](https://github.com/efrizalde/koko/pull/569)
- [Block leaving a draft whose save failed](https://github.com/efrizalde/koko/pull/574)
- [Plain pencil for Changes](https://github.com/efrizalde/koko/pull/564)
- [Mobile pinned notes as a gallery with project chips](https://github.com/efrizalde/koko/pull/565)
- [Mobile @image attachment mentions](https://github.com/efrizalde/koko/pull/572)
- [Mobile tokens as glyph-led accent text](https://github.com/efrizalde/koko/pull/573)
- [Mobile one running row per command](https://github.com/efrizalde/koko/pull/571)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.4)

### Stable 0.2.3 · 2026-12-14

Settings can now reset Koko to a fresh install, appearance gains per-theme contrast with full opacity ranges and Clear on Windows, and a crash writes a crash file that offers a redacted report on the next start. Scheduled runs wait for a confirmed wake after sleep instead of firing into a brief background wake, and scheduled-run prompts collapse into a quiet source caption. Activity gains a New thread action in its header with a folder icon for Add project, and its Show more controls move into Settled. Working rows show structured tool previews on desktop and mobile, the chat PR card can choose the merge method and approve from its header, merge queues show position and allow removal, and adjacent queued follow-ups merge into one message while queued sends to older machines drop their attachments. The composer shows model favorites from added accounts, audio attachments go to models that accept audio, image attachments stop before a text-only model, and a failed provider start no longer quarantines the thread. Project scripts import kk.json and expand inline, the transcript scrollbar hides when idle, linked local videos play inline, diagrams pan and zoom in the expanded tab, file links open in the thread diff, selected file lines quote into the composer, skill chips open their skill file, and agents can rename their own thread. Settings search lands on the matching section, the palette gains Active, Archived and All status tabs, and personal mention reminders arrive in group threads. On mobile, approvals ask the question in the card headline, brief reconnect drops no longer read as offline, home gains overview counts and inbox shelves, reading position restores when returning to a thread, and attachments pre-upload concurrently, survive backgrounding, and retry per file.

- [Reset Koko to a fresh install from Settings](https://github.com/efrizalde/koko/pull/547)
- [Per-theme contrast, full opacity ranges and Clear on Windows](https://github.com/efrizalde/koko/pull/543)
- [Crash file and report offer on the next start](https://github.com/efrizalde/koko/pull/545)
- [Scheduled runs wait for a confirmed wake after sleep](https://github.com/efrizalde/koko/pull/544)
- [Collapse scheduled-run prompts into a quiet source caption](https://github.com/efrizalde/koko/pull/522)
- [New thread in the Activity header, folder icon for Add project](https://github.com/efrizalde/koko/pull/546)
- [Move Activity Show more controls into Settled](https://github.com/efrizalde/koko/pull/540)
- [Structured Working previews on desktop and mobile](https://github.com/efrizalde/koko/pull/538)
- [Choose the merge method from the chat PR card](https://github.com/efrizalde/koko/pull/503)
- [Approve a pull request from its header in two clicks](https://github.com/efrizalde/koko/pull/515)
- [Merge queues: enqueue, show position, remove](https://github.com/efrizalde/koko/pull/524)
- [Merge adjacent queued follow-ups into one message](https://github.com/efrizalde/koko/pull/542)
- [Deliver queued sends to older machines without attachments](https://github.com/efrizalde/koko/pull/510)
- [Show model favorites from added accounts](https://github.com/efrizalde/koko/pull/513)
- [Send audio attachments to models that accept audio](https://github.com/efrizalde/koko/pull/541)
- [Stop image attachments before a text-only model](https://github.com/efrizalde/koko/pull/519)
- [A failed provider start must not quarantine the thread](https://github.com/efrizalde/koko/pull/516)
- [Import kk.json and expand project actions inline](https://github.com/efrizalde/koko/pull/504)
- [Hide the transcript scrollbar when idle](https://github.com/efrizalde/koko/pull/505)
- [Play linked local videos inline in assistant replies](https://github.com/efrizalde/koko/pull/537)
- [Pan and zoom diagrams in the expanded tab](https://github.com/efrizalde/koko/pull/518)
- [Open a chat file link in the thread diff](https://github.com/efrizalde/koko/pull/517)
- [Quote selected file lines into the composer](https://github.com/efrizalde/koko/pull/525)
- [Open the skill file from a sent skill chip](https://github.com/efrizalde/koko/pull/520)
- [Let an agent rename its own thread](https://github.com/efrizalde/koko/pull/539)
- [Settings search lands on the matching section](https://github.com/efrizalde/koko/pull/511)
- [Palette Active, Archived and All status tabs](https://github.com/efrizalde/koko/pull/512)
- [Personal mention reminders in group threads](https://github.com/efrizalde/koko/pull/514)
- [Mobile approvals ask the question in the card headline](https://github.com/efrizalde/koko/pull/506)
- [Mobile reconnect grace so brief drops do not read as offline](https://github.com/efrizalde/koko/pull/507)
- [Mobile home overview counts and inbox shelves](https://github.com/efrizalde/koko/pull/508)
- [Preview zoom, appearance, find and clear site data](https://github.com/efrizalde/koko/pull/509)
- [Mobile reading position restores when returning to a thread](https://github.com/efrizalde/koko/pull/521)
- [Mobile attachments pre-upload concurrently and retry per file](https://github.com/efrizalde/koko/pull/523)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.3)

### Stable 0.2.2 · 2026-12-14

UltraCode is now its own toggle, independent of effort, on supported Claude models: turning it on or off no longer changes your effort level, unsupported models keep it disabled, and the model picker reopens Favorites after a favorite pick and applies another provider's effort only when you pick one of its models. Thread details and Activity are more predictable: the details panel hides its scrollbar while staying scrollable, its visibility checklist matches what is shown, checking Notes opens an empty editor, a detected pull request appears under Linked items, the Open in row remembers your editor, Activity group headers stay sticky with Settled starting collapsed, and side chats created after a delivered steering message no longer break. Behind the scenes, client notifications on the daemon's tool endpoint are accepted silently and never answered, so a notification right after discovery can no longer drop the server before its tools list. And a send held by its agent's update now shows as waiting for that update on desktop and mobile; if the update fails or takes too long, the send fails cleanly with a typed, retryable reason instead of starting a turn, and queued follow-ups stay held by the agent they were aimed at until its update ends.

- [Separate UltraCode from effort and fix model picker switching](https://github.com/efrizalde/koko/pull/490)
- [Fix thread details, Activity groups, and side-chat creation](https://github.com/efrizalde/koko/pull/500)
- [Accept client notifications silently, never answer them](https://github.com/efrizalde/koko/pull/491)
- [Show a send waiting on its agent update, fail it cleanly if the update fails](https://github.com/efrizalde/koko/pull/501)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.2)

### Stable 0.2.1 · 2026-12-14

A hotfix for translucent windows. Your own messages no longer turn grey: on whole-window glass the fade meant for very long, collapsed messages was applied to every message, so a one-line message faded out completely and short ones lost their last lines. It now appears only on messages that are actually collapsed behind Show more. The Queue and Steer control beside the stop button rests as its icon again; hovering slides the mode name and chevron out beside it without moving the icon, and clicking anywhere on it opens the Queue and Steer menu. Enter and Cmd or Ctrl+Enter still send.

- [Stop fading user messages on glass; steer pill rests as an icon](https://github.com/efrizalde/koko/pull/488)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.1)

### Stable 0.2.0 · 2026-12-14

Koko's desktop is rebuilt around your threads. The sidebar switches between Projects, which groups threads under sticky project headers with icons from the owning machine and keeps coordinators above their agents, and Activity, which sorts threads into Pinned, Active, Working, and Settled. You can settle an idle thread without archiving it, undo that, or reopen it later, and new activity brings it back. Each thread now restores its own right dock and a compact Thread details card with workspace and Git controls, agent lineage, workflow progress, tasks, linked PRs and issues, pins, and notes, plus optional live CPU, memory, and disk use (older daemons keep working without it). Side chats branch off the main conversation or a selection and hand context back through the composer without sending. Chat is faster and richer: Markdown links stay clickable while a reply streams, animated GIF and WebP play inline, videos click to play, and Mermaid diagrams and math render without a web view across chat, PRs, and issues, which also read GitHub, GitLab, Gitea, Bitbucket, and Azure DevOps formatting. Screen readers hear more roles and live announcements. The composer, model picker, and effort slider do far less work per keystroke and per streamed update. Usage compares cost, tokens, and turns by provider over time, with hourly detail for the last day, weekly active hours, and input, output, and cached token counts. Resume Session's agent and project menus open above the dialog again, searches stay on the selected machine, and repeated history scans are reused. Known limitation: Cursor lists legacy sessions after newer SDK sessions, so a recent legacy conversation can appear on a later page.

- [Per-thread dock, thread details, and side chats](https://github.com/efrizalde/koko/pull/466)
- [Projects and Activity sidebar views, settle and reopen](https://github.com/efrizalde/koko/pull/453)
- [Faster chat, streaming links, inline media, Mermaid and math, multi-forge Markdown](https://github.com/efrizalde/koko/pull/485)
- [Usage compares provider costs, tokens, and turns over time](https://github.com/efrizalde/koko/pull/448)
- [Faster composer, model picker, and queue](https://github.com/efrizalde/koko/pull/452)
- [Resume Session menus, machine routing, and search performance](https://github.com/efrizalde/koko/pull/486)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.2.0)

### Stable 0.1.13 · 2026-12-13

The Windows desktop installer is back. Microsoft replaced the WebView2 bootstrapper behind its permanent link, which broke the pinned download check and left the 0.1.12 release without a Windows installer; the pin now matches the current file, and packaging still requires Microsoft's own signature before anything ships.

- [Update the WebView2 bootstrapper pin](https://github.com/efrizalde/koko/pull/449)

### Stable 0.1.12 · 2026-12-13

Threads gain a lot of memory and control: fork a thread from a specific turn with a visible source boundary, pin individual messages, generate a cached recap of a long thread in place, export a thread as a ZIP with readable and machine-readable transcripts, and act on any selection by quoting it into the composer or starting a new chat from it. Very long user messages collapse with Show more, expired questions restore their typed answers into the composer, and the diff layout is remembered per thread with a Settings default. The model picker is refreshed, UltraCode adapts to each model, starred favorites remember their effort and speed, and the composer keeps queue actions clear while showing the live steering mode. Generated commit messages and pull request text can follow a chosen writing style. Usage gains a quota recovery forecast across accounts and a patterns view with projects, active hours, and unknown usage shown as unknown. Schedules can be shared through the repository, a device can pair with a headless host from the command line, compaction prepares in the background and switches between turns, and the computer can optionally stay awake while agents work. Update downloads resume instead of restarting, panels open proactively as work finishes and remember dismissal, and a one-time What's new appears after updates with release history in Settings. Typing gets faster with trimmed per-keystroke work and chord-intercepted copy, cut, undo, and paste. Fixes cover checking the native transcript before resuming, opening the first file of a packed file link, capping attachments a queued send keeps for an away machine, and telling git failures apart from plain folders so a skipped checkpoint says why.

- [Resume interrupted update downloads](https://github.com/efrizalde/koko/pull/367)
- [Fork a thread from a specific turn](https://github.com/efrizalde/koko/pull/368)
- [Expired questions restore their typed answers](https://github.com/efrizalde/koko/pull/369)
- [Cached recap of a long thread](https://github.com/efrizalde/koko/pull/372)
- [Pin individual messages in a thread](https://github.com/efrizalde/koko/pull/373)
- [One-time What's new and release history in Settings](https://github.com/efrizalde/koko/pull/374)
- [Faster typing with trimmed per-keystroke work](https://github.com/efrizalde/koko/pull/377)
- [Optionally keep the computer awake while agents work](https://github.com/efrizalde/koko/pull/378)
- [Copy, cut, undo, and paste intercepted as chords](https://github.com/efrizalde/koko/pull/379)
- [Starred model favorites remember effort and speed](https://github.com/efrizalde/koko/pull/380)
- [Very long user messages collapse with Show more](https://github.com/efrizalde/koko/pull/381)
- [Diff layout remembered per thread](https://github.com/efrizalde/koko/pull/382)
- [Writing style for generated commit and pull request text](https://github.com/efrizalde/koko/pull/398)
- [Export a thread as a ZIP](https://github.com/efrizalde/koko/pull/399)
- [Selection actions: quote, shortcuts, new chat from a selection](https://github.com/efrizalde/koko/pull/400)
- [Forecast quota recovery across accounts](https://github.com/efrizalde/koko/pull/401)
- [Share schedules through the repository](https://github.com/efrizalde/koko/pull/402)
- [Pair a device with a headless host from the command line](https://github.com/efrizalde/koko/pull/403)
- [Compaction prepared in the background](https://github.com/efrizalde/koko/pull/404)
- [Check the native transcript exists before resuming](https://github.com/efrizalde/koko/pull/405)
- [Panels open proactively as work finishes](https://github.com/efrizalde/koko/pull/406)
- [Usage patterns: projects, active hours, unknown shown as unknown](https://github.com/efrizalde/koko/pull/407)
- [Open the first file of a link that packs several](https://github.com/efrizalde/koko/pull/428)
- [Cap attachments a queued send keeps for an away machine](https://github.com/efrizalde/koko/pull/429)
- [Git failures told apart from plain folders](https://github.com/efrizalde/koko/pull/430)
- [Queue actions clear, live steering mode shown](https://github.com/efrizalde/koko/pull/431)
- [Refreshed model picker, UltraCode adapts to each model](https://github.com/efrizalde/koko/pull/432)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.12)

### Stable 0.1.11 · 2026-12-12

The Usage page gains tabs over the pooled limits surface, with fill-mode bars kept, and the rail Updates button is readable again. Provider subagent threads are read-only, and sends to them are refused with a typed error naming the parent thread. An OS badge counts threads needing attention from the same attention model as the rail dots, and failed-thread attention now expires after four hours while blocked and finished-unseen attention never expire. Finished-turn notifications quote the reply's first line, with credential shapes scrubbed before anything reaches an OS notification. Files can save automatically after typing pauses, and conflicted buffers are never autosaved over. Agent-refused picker values are remembered and stop being offered, and the model picker gains a richer effort slider while typing and chat loading get noticeably faster. SVG code fences in replies render as pictures, rebuilt from a strict whitelist so no script runs. Queued follow-ups can be reordered with neighbor-anchored moves. A message can be shared as an image, diagrams, formulas, and SVG pictures included, paginated for long messages.

- [Usage and Limits tabs on the Usage page](https://github.com/efrizalde/koko/pull/183)
- [Rail Updates Available button readable again](https://github.com/efrizalde/koko/pull/352)
- [Provider subagent threads read-only with typed send refusals](https://github.com/efrizalde/koko/pull/355)
- [OS badge count for threads needing attention](https://github.com/efrizalde/koko/pull/356)
- [Finished-turn notifications quote the reply's first line](https://github.com/efrizalde/koko/pull/358)
- [Optional editor autosave after typing pauses](https://github.com/efrizalde/koko/pull/360)
- [Agent-refused picker values remembered](https://github.com/efrizalde/koko/pull/361)
- [SVG code fences render as pictures, safely](https://github.com/efrizalde/koko/pull/362)
- [Failed-thread attention expires after four hours](https://github.com/efrizalde/koko/pull/363)
- [Reorder queued follow-ups with neighbor-anchored moves](https://github.com/efrizalde/koko/pull/364)
- [Share a message as an image, diagrams included](https://github.com/efrizalde/koko/pull/365)
- [Model picker effort UX upgrade and faster typing and chat](https://github.com/efrizalde/koko/pull/366)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.11)

### Stable 0.1.10 · 2026-12-11

This release stops lending subscription logins between machines and posing as another client. You can edit an earlier prompt and rewind the conversation, choosing whether to keep the files it changed, and regenerate the last reply. The composer gains mentions for pull requests, projects, and models, a Queue or Steer picker, stray typing and paste landing in the composer, and send-and-advance to the next thread or a background start. Usage and subscription limits now pool across machines, limit bars can fill by used or remaining, and new threads balance across machines that are reliably online. Terminals keep far more scrollback, record searchable command history with exit status, and accept a shell override. Inbound record threads stay hidden and inert, attachments ride along with sends queued for an away machine, orphaned uploads are reclaimed, and a stuck file can no longer wedge previews. Transcript tables copy as Markdown, CSV, HTML, or spreadsheet text, shell code blocks run in the thread's terminal, reply images group into a gallery strip, and browser interactions can be recorded from the preview tab. Mobile reads pull requests on the thread's own machine, follows every live machine's events, previews subtitle and transcript attachments as text, and no longer opens the skill panel on prices. New Thread starts in the current scope, Markdown front matter edits as properties, panel animation speed is adjustable, and an unreadable UI state file is preserved instead of overwritten.

- [Stop lending subscription logins](https://github.com/efrizalde/koko/pull/188)
- [Edit an earlier prompt with a keep-changes choice](https://github.com/efrizalde/koko/pull/321)
- [Mention pull requests, projects, and models](https://github.com/efrizalde/koko/pull/346)
- [Queue or Steer picker in the composer](https://github.com/efrizalde/koko/pull/318)
- [Stray typing and paste land in the composer](https://github.com/efrizalde/koko/pull/325)
- [Send and advance to the next thread](https://github.com/efrizalde/koko/pull/326)
- [Usage and limits pooled across machines](https://github.com/efrizalde/koko/pull/329)
- [Limit bars fill by used or remaining](https://github.com/efrizalde/koko/pull/182)
- [New threads balanced across machines](https://github.com/efrizalde/koko/pull/348)
- [More terminal scrollback and a shell override](https://github.com/efrizalde/koko/pull/327)
- [Searchable terminal command history](https://github.com/efrizalde/koko/pull/184)
- [Inbound record threads hidden and inert](https://github.com/efrizalde/koko/pull/315)
- [Inbound threads get a bar instead of a composer](https://github.com/efrizalde/koko/pull/222)
- [Attachments carried with sends to away machines](https://github.com/efrizalde/koko/pull/225)
- [Orphaned uploads reclaimed](https://github.com/efrizalde/koko/pull/317)
- [Bounded workspace file reads](https://github.com/efrizalde/koko/pull/322)
- [Copy tables as Markdown, CSV, HTML, or spreadsheet text](https://github.com/efrizalde/koko/pull/323)
- [Run a shell code block in the terminal](https://github.com/efrizalde/koko/pull/324)
- [Reply images grouped into a gallery strip](https://github.com/efrizalde/koko/pull/185)
- [Record browser interactions from the preview tab](https://github.com/efrizalde/koko/pull/350)
- [Mobile: pull requests read on the thread's machine](https://github.com/efrizalde/koko/pull/319)
- [Mobile: follow every live machine's events](https://github.com/efrizalde/koko/pull/320)
- [Mobile: subtitle and transcript previews](https://github.com/efrizalde/koko/pull/353)
- [Mobile: prices no longer open the skill panel](https://github.com/efrizalde/koko/pull/351)
- [New Thread starts in the current scope](https://github.com/efrizalde/koko/pull/180)
- [Subagent results previewed as clean text](https://github.com/efrizalde/koko/pull/181)
- [Open a terminal in the thread's worktree](https://github.com/efrizalde/koko/pull/186)
- [Edit Markdown front matter as properties](https://github.com/efrizalde/koko/pull/187)
- [Pairing invitation shown once created](https://github.com/efrizalde/koko/pull/347)
- [Response images load again](https://github.com/efrizalde/koko/pull/349)
- [Wait for harness updates instead of refusing sends](https://github.com/efrizalde/koko/pull/221)
- [Protocol buffer Python outputs classified as generated](https://github.com/efrizalde/koko/pull/223)
- [On-screen check that a live visual stays on its row](https://github.com/efrizalde/koko/pull/224)
- [Unreadable UI state file preserved](https://github.com/efrizalde/koko/pull/229)
- [Error text cut at grapheme boundaries](https://github.com/efrizalde/koko/pull/230)
- [File links prefer a literal :number name](https://github.com/efrizalde/koko/pull/231)
- [Footnotes kept out of comment previews](https://github.com/efrizalde/koko/pull/232)
- [Agent notes and tasks open on the owning machine](https://github.com/efrizalde/koko/pull/247)
- [Design system documented in DESIGN.md](https://github.com/efrizalde/koko/pull/316)
- [Panel animation duration setting](https://github.com/efrizalde/koko/pull/328)
- [Copy the active surface's link or path](https://github.com/efrizalde/koko/pull/354)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.10)

### Stable 0.1.9 · 2026-12-10

Approval cards now name the concrete file paths and commands a request will touch, with secret-shaped text masked, so approving an agent action never means guessing what it does. Diffs classify generated files (lockfiles, `@generated` output), list them last, and start them collapsed, and files saved in legacy encodings decode into readable diffs instead of replacement characters. Workspace diffs report the branch actually checked out, and archived-thread search snippets tolerate empty text. MCP servers an agent cannot use are named in a once-per-session warning instead of being skipped silently, and a GitHub "not found" answer now says which account it was for, with a private-repo explanation. The terminal sends modified Insert keys to programs and draws underlines in the color the program sets (SGR 58). Reverted turns mark their edited files and open diffs as discarded, .jfif photos are accepted as JPEG images everywhere, and on Windows a background updater no longer flashes a console window.

- [Approval cards name concrete paths and commands](https://github.com/efrizalde/koko/pull/162)
- [Generated files classified, listed last, collapsed](https://github.com/efrizalde/koko/pull/156)
- [Legacy-encoded files decoded in diffs](https://github.com/efrizalde/koko/pull/164)
- [Workspace diffs report the checked-out branch](https://github.com/efrizalde/koko/pull/154)
- [Archive search tolerates empty-text snippets](https://github.com/efrizalde/koko/pull/155)
- [MCP servers an agent cannot use are named](https://github.com/efrizalde/koko/pull/159)
- [GitHub not-found answers name the account](https://github.com/efrizalde/koko/pull/163)
- [Modified Insert keys reach terminal programs](https://github.com/efrizalde/koko/pull/158)
- [Terminal underlines in the program's color (SGR 58)](https://github.com/efrizalde/koko/pull/160)
- [Reverted turns marked discarded](https://github.com/efrizalde/koko/pull/152)
- [.jfif photos accepted as JPEG](https://github.com/efrizalde/koko/pull/161)
- [Windows: no console flash from a background updater](https://github.com/efrizalde/koko/pull/153)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.9)

### Stable 0.1.8 · 2026-12-09

Display math now typesets in replies and Markdown previews, with inline math kept as styled text behind a currency guard and a setting to turn it off. Settings files that fail validation are named with the rejection reason and a recovery path instead of failing quietly, and schedules pause with a clear reason when their kept thread moves to another machine. GitLab checks no longer fail on jobs that are allowed to fail, worktree cleanup recognizes branches landed by rebase, cherry-pick, or squash, and the inline-visuals check ignores viewport units inside CSS comments and strings. On desktop, the thinking level leaves the chat footer, fast mode becomes a switch in the model dialog, queue and steer collapse into one icon, and Activity task actions become right-aligned icon buttons with tooltips; on Windows the desktop launches the daemon directly instead of through a headless console host. Mobile opens the Agents sheet instantly from cached lists and stops needless redraws across thread rows. Pull requests now follow a template that requires screenshots for UI changes.

- [Display math typesetting](https://github.com/efrizalde/koko/pull/81)
- [Settings rejection diagnosis](https://github.com/efrizalde/koko/pull/120)
- [Schedule pause when the kept thread moved](https://github.com/efrizalde/koko/pull/124)
- [Mobile: instant Agents sheet, fewer redraws](https://github.com/efrizalde/koko/pull/127)
- [Windows: launch the daemon directly](https://github.com/efrizalde/koko/pull/131)
- [GitLab checks ignore allowed-to-fail jobs](https://github.com/efrizalde/koko/pull/136)
- [Pull request template with screenshot rule](https://github.com/efrizalde/koko/pull/137)
- [Thinking level and fast-mode switch](https://github.com/efrizalde/koko/pull/138)
- [Worktree cleanup recognizes rebase, cherry-pick, and squash landings](https://github.com/efrizalde/koko/pull/139)
- [Queue and steer as one icon](https://github.com/efrizalde/koko/pull/140)
- [Visuals check ignores viewport units in comments and strings](https://github.com/efrizalde/koko/pull/141)
- [Activity task actions as icon buttons](https://github.com/efrizalde/koko/pull/142)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.8)

### Stable 0.1.7 · 2026-12-09

A large catch-up release. The composer gains large-paste attachments with a per-message attachment budget, prompt stash with sent-prompt recall and queued-message editing, quote-to-composer citation chips, and a reasoning-effort bar; remote threads now scope to their owner machine. Transcripts gain density controls, alert callouts with wiki links and repaired tables, reference-style links that survive chunking, grapheme-safe truncation, and accent-insensitive search across the palette, thread search, and mobile. Archived threads are searchable with project, date, and changed-files filters, and diffs gain sources and display options. GitLab merge requests merge reliably with real refusal reasons and auto-merge support, sensitive keys are entered through a safe masked prompt, and new worktrees seed matching dependencies. Mobile shows reply previews and tall images at their own shape, stars favorite models, resolves project labels through the logical project, and no longer calls tasks or notes deleted before a fresh read confirms it. Briefly reconnecting machines stay live, wrapped shell commands are labeled by the command they run, the desktop recovers from a stale saved port, threads can be marked unread with an attention jump, and F6 cycles focus areas with full keyboard thread-list driving.

- [Composer owner-machine scoping](https://github.com/efrizalde/koko/pull/59)
- [Collapsible request cards](https://github.com/efrizalde/koko/pull/60)
- [Large pastes attach as a text file](https://github.com/efrizalde/koko/pull/61)
- [Transcript density setting](https://github.com/efrizalde/koko/pull/62)
- [Mark unread and attention jump](https://github.com/efrizalde/koko/pull/63)
- [Attachment thumbnails and per-message budget](https://github.com/efrizalde/koko/pull/64)
- [Quote reply text as citation chips](https://github.com/efrizalde/koko/pull/65)
- [Reasoning effort bars](https://github.com/efrizalde/koko/pull/66)
- [Markdown alerts, wiki links, and table repair](https://github.com/efrizalde/koko/pull/67)
- [Archived thread search](https://github.com/efrizalde/koko/pull/68)
- [Prompt stash, recall, and queued-message editing](https://github.com/efrizalde/koko/pull/69)
- [Worktree dependency seeding](https://github.com/efrizalde/koko/pull/70)
- [Diff sources and display options](https://github.com/efrizalde/koko/pull/71)
- [F6 focus cycling and keyboard thread list](https://github.com/efrizalde/koko/pull/72)
- [Mobile: no false deleted tasks or notes](https://github.com/efrizalde/koko/pull/77)
- [Mobile: thread-row reply previews](https://github.com/efrizalde/koko/pull/78)
- [Reconnect grace and away-machine naming](https://github.com/efrizalde/koko/pull/79)
- [Wrapped shell command labels](https://github.com/efrizalde/koko/pull/80)
- [Mobile: tall reply images at their own shape](https://github.com/efrizalde/koko/pull/87)
- [Mobile: favorite models](https://github.com/efrizalde/koko/pull/88)
- [Mobile: logical project labels](https://github.com/efrizalde/koko/pull/89)
- [Grapheme-safe truncation](https://github.com/efrizalde/koko/pull/90)
- [Accent-insensitive search](https://github.com/efrizalde/koko/pull/91)
- [Shell labels after lookup guards and abbreviated flags](https://github.com/efrizalde/koko/pull/94)
- [Reliable GitLab merges with real refusal reasons](https://github.com/efrizalde/koko/pull/95)
- [Safe masked secret prompt](https://github.com/efrizalde/koko/pull/96)
- [Stale desktop port recovery](https://github.com/efrizalde/koko/pull/118)
- [Markdown reference definitions across pieces](https://github.com/efrizalde/koko/pull/119)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.7)

### Stable 0.1.6 · 2026-12-08

GitLab pipeline and job views now normalize pipeline states, ordered stages, paginated jobs, live traces, and downstream triggers. Desktop appearance controls match the effective readability range with adjustable Windows backdrop tinting, mobile threads resolve project labels across machines, and Windows background usage probes avoid spawning helper consoles. This release also aligns the secret-scanning history baseline after the repository refresh.

- [Appearance opacity and Windows backdrops](https://github.com/efrizalde/koko/pull/28)
- [GitLab pipeline and job views](https://github.com/efrizalde/koko/pull/29)
- [Mobile project labels across machines](https://github.com/efrizalde/koko/pull/30)
- [Refreshed security scan baseline](https://github.com/efrizalde/koko/pull/31)
- [Windows background usage-probe console suppression](https://github.com/efrizalde/koko/pull/32)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.6)

### Stable 0.1.5

GitLab merge request reviews now paginate diffs, populate timelines with commits and notes, and reflect pipeline and merge status accurately. Windows hides daemon and helper console windows via `conhost.exe --headless` and `no_window`, and OMP background tasks reconcile cleanly when turns finish. This release also updates `serde_json` to `1.0.157` (`RUSTSEC-2026-0649`), pins the updated GPUIX native fork, refreshes onboarding copy, and rewrites the Koko handbooks.

- [Onboarding welcome copy](https://github.com/efrizalde/koko/pull/37)
- [serde_json security update](https://github.com/efrizalde/koko/pull/38)
- [GitLab merge request review fixes](https://github.com/efrizalde/koko/pull/39)
- [Windows headless console and OMP task reconciliation](https://github.com/efrizalde/koko/pull/40)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.5)

### Stable 0.1.4

Review GitLab merge requests and pipelines from the desktop alongside GitHub work. Replies can show previews, machine recovery handles offline hosts, Antigravity reports usage, and WebSocket traffic can use compression. The mobile source moves to Expo SDK 58, with JavaScript dependency advisories enforced in CI.

- [GitLab integration](https://github.com/efrizalde/koko/pull/33)
- [Desktop and daemon changes](https://github.com/efrizalde/koko/pull/35)
- [Dependency checks and mobile upgrade](https://github.com/efrizalde/koko/pull/24)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.4)

### Stable 0.1.3

The [published files and release notes](https://github.com/efrizalde/koko/releases/tag/release-v0.1.3) describe this build. Use the [0.1.2 → 0.1.3 comparison](https://github.com/efrizalde/koko/compare/release-v0.1.2...release-v0.1.3) to inspect the source changes.

### Stable 0.1.2

Open the [0.1.2 distribution](https://github.com/efrizalde/koko/releases/tag/release-v0.1.2) or the [diff from 0.1.1](https://github.com/efrizalde/koko/compare/release-v0.1.1...release-v0.1.2).

### Stable 0.1.1

Windows got an x64 setup executable and Android got its companion APK. The daemon and desktop gained provider switches for each machine. On Windows, the launcher now resolves the CLI from `bin/koko.exe`, avoiding a collision with the GUI executable on case-insensitive filesystems.

This release also corrected migration receipt retention, relay cookie scoping, and login-broker rotation and rebinding. Documentation gained an Indonesian version update, and ordinary CI moved to pull-request checks on Linux.

### Initial 0.1.0 alpha

The first Koko build brought out the renamed desktop app, daemon, terminal client, and phone companion with the initial set of security protections.
