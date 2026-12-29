# Pi integration contract

Maintainer contract for the Pi driver in `../pi.rs`, `extension.rs`,
`extension.ts`, `models.rs`, and `../sessions/pi.rs`. User setup lives in the
[guide](../../../../GUIDE.md#pi-and-oh-my-pi); this document records what must
not break when the driver changes. Every row names the test that proves it
today. A row whose test disappears is a contract change, not a cleanup.

Verified against `main` at `e3c5f568` (0.2.10). Oh My Pi (OMP) shares this
module through a flavor switch; where the two differ, both behaviors are
stated, because a change for one flavor silently breaking the other is the
usual failure here.

## Protocol and version floor

- One long-lived child per session, JSONL RPC over stdio (`--mode rpc`).
  Requests carry a generated `id` and `type`; `response` frames resolve them.
  A request that times out (60 s, or 600 s for `prompt`, `compact`, and OMP
  `handoff`) fails, except while an approval is pending: user think time is
  not a hung provider. A timed-out prompt, compact, or handoff kills the
  child so the saved conversation can resume cleanly.
- Pi must be 0.80.5 or later. The floor is checked at probe and again at
  spawn; an unreadable version refuses the spawn rather than guessing. OMP
  must be 18.0.0 or later at probe.
- OMP announces `ready`, then Koko negotiates protocol v2 for chunked frames
  (frames over 1 MiB arrive as `rpc_chunk` parts and are reassembled before
  handling) and subscribes to subagent progress. Pi has neither frame.
- Run completion differs: Pi settles with `agent_settled`; OMP marks the last
  `agent_end` with `isTerminal`. A non-terminal `agent_end` is a per-attempt
  event, never turn settlement, on either flavor.
- Unknown frame types are recorded as bounded diagnostics, not dropped
  silently and not shown as transcript rows.

## Who owns what

| Concern | Owner | Koko's part |
| :--- | :--- | :--- |
| Credentials and logins | Pi, in its agent directory | Never read, copied, or lent. The model probe runs `--offline` so a startup catalog refresh cannot renew a login and lose the renewed token when the probe stops, and it closes input first so Pi can finish saving. |
| Models and providers | Pi's catalog and config | Koko lists only what Pi reports (see Controls). It never invents a provider, protocol, or capacity for a model Pi did not describe. |
| Project trust | Pi's `trust.json` and its own policy | Koko never passes a trust override to a session and never answers a trust prompt. In RPC mode Pi skips an untrusted folder's settings, extensions, skills, and prompts; the bundled extension says so once per session unless the folder was explicitly declined. The model probe is the one exception: after a startup dialog or early exit it retries once with `--no-approve`, leaves the folder's resources unloaded, and reports that project models were left out. |
| Sessions | Pi's session files under the agent directory | Koko binds the thread to the session id Pi reports, resumes with `--session <id>`, and follows an extension-made session switch (`ctx.newSession()` and friends) by rebinding and warning that earlier turns can no longer be rewound. Import reads session files by exact native id, never by a client-supplied path. |
| Permission enforcement | Koko's bundled extension (Pi), OMP's approval tiers plus the extension when a tool bridge is configured | See Permissions. |
| App tools | The daemon, through the extension bridge | See App tools. |

Account and profile isolation is environment, not driver logic: the daemon
supplies `PI_CODING_AGENT_DIR` or the OMP profile in the session environment,
and the driver passes the environment through. The driver does not scrub
`HOME` or other ambient variables, so an isolated account is only as isolated
as the environment the daemon built for it. What the driver does guarantee:
bridge variables (`KOKO_PI_APP_TOOLS`, `KOKO_PI_SYSTEM_PROMPT`, and the
coordinator policy variables) are removed from the inherited environment
before Koko's own values are set, so a stale value from the daemon's
environment cannot widen a session. Each session is its own process with its
own staged extension copy, so extension state, exact-call grants, and
provider registrations made inside one session cannot leak into another
thread's process; anything Pi persists to the shared agent directory is Pi's
own doing and is shared by design.

## Controls: models and effort

- Discovery asks Pi itself (`get_state`, then `get_available_models`) in the
  project and environment the thread will use, with `--no-session` so the
  probe leaves no history. Without a project it runs in a private empty
  folder, never the daemon's working directory. A startup dialog is
  cancelled, never approved, and reported; the retry without project
  resources happens once, and only for a dialog block or an early exit.
  Tests: `rpc_probe_is_ephemeral_and_uses_project_context`,
  `startup_dialog_is_cancelled_without_approval_and_reported`,
  `blocked_startup_is_retried_without_project_resources`,
  `an_early_exit_is_retried_once_without_project_resources`,
  `a_failed_answer_is_not_retried`,
  `probe_without_a_project_runs_in_its_own_empty_folder`,
  `timeout_kills_extension_descendants`.
- A failed listing does not make Pi unavailable: the provider stays usable
  with Pi's configured model and a plain explanation. A selected custom
  model missing from the catalog answer is retained from `get_state` as the
  default instead of leaving the picker without a fallback. Tests:
  `the_provider_status_for_a_failed_listing_is_plain`,
  `retains_the_configured_model_when_the_catalog_omits_it`,
  `malformed_catalog_is_a_discovery_error`.
- Selectors are `provider/model`, and both halves may contain `/`. Switching
  splits the selector where Pi itself reports the provider to end
  (`get_available_models`), falling back to the first slash only when Pi has
  no such model. Test: `selectors_split_where_pi_reports_the_provider_to_end`,
  `model_selectors_follow_the_split_pi_reports`.
- Advertised thinking levels are the levels that will actually be honored:
  a non-reasoning model advertises none, base levels are on unless the
  model's map disables them with `null`, and `xhigh`/`max` appear only when
  explicitly enabled. A configured level the model omits is clamped the way
  Pi clamps it, next higher supported level first, then nearest lower.
  Asking for an unlisted level is refused by name. Tests:
  `parses_models_defaults_and_actual_thinking_capabilities`,
  `thinking_map_defaults_base_levels_and_can_disable_each_one`,
  `thinking_validation_uses_the_selected_models_actual_levels`.
- Context capacity comes from Pi's reported `contextWindow`; usage moves
  live while Pi streams (0.84.2 and later attach running usage to updates)
  and is reconciled at turn end. A stats answer that arrives after the next
  turn started cannot overwrite it. Tests:
  `context_usage_moves_while_pi_streams_an_answer`,
  `stale_stats_cannot_overwrite_the_next_turn`. OMP context windows are
  remembered in memory only, to scale compaction keep-recent on small
  windows at the next launch; nothing is persisted, and an explicit user
  keep-recent value is never scaled over. Tests:
  `a_small_omp_window_scales_keep_recent_below_the_trigger_line`,
  `an_explicit_keep_recent_in_the_users_config_is_detected`.
- Model and effort switches are serialized on the same command gate as
  prompts and steers, so a switch cannot interleave with a dispatch.

## Steering versus queueing

- A steer is a `prompt` with `streamingBehavior: "steer"`, sent only while a
  turn is active, not settling, not stopping, and not manually compacting.
  Pi either queues it into the running turn (answer `disposition: "queued"`)
  or an extension command or input handler consumes it; only queued steers
  are remembered for the Stop notice. A rejected prompt or steer leaves the
  active turn unchanged. Tests:
  `rejected_prompt_and_steer_leave_the_active_turn_unchanged`,
  `a_handled_command_is_not_counted_among_the_queued_steers`.
- Dispatch is serialized per thread on the command gate. A prompt that must
  wait for compaction waits outside the gate, so steers, model changes, and
  Stop are not stuck behind it; while it waits, a steer is refused at once
  with "queue instead", because the caller holds the turn lock Stop needs.
  Tests: `a_steer_and_stop_are_not_blocked_by_a_prompt_waiting_for_compaction`,
  `a_send_holds_steers_back_only_while_pi_is_compacting`,
  `a_send_that_ends_never_clears_the_hold_of_the_next_one`.
- Queueing a follow-up is the daemon's job, not the driver's: the driver
  refuses a second prompt while a turn is active and lets the orchestrator
  queue it. Nothing in the driver replays a queued message on its own.

## Permissions

Pi has no native approval channel Koko can answer, so enforcement is the
bundled extension's blocking `tool_call` hook. It is staged per session in a
private temporary directory (mode `0700`/`0600` on Unix; on Windows the temp
directory's ACLs apply, which the guide calls out) and removed on drop.
Test: `staged_extension_is_private_and_removed_on_drop`.

| Koko mode | Pi (extension hook) | OMP |
| :--- | :--- | :--- |
| Supervised | Read-only built-ins (`read`, `grep`, `find`, `ls`) and configured app tools run; every other call asks. | `--approval-mode always-ask`; asks arrive as `select` UI requests. |
| Accept edits | Supervised, plus `edit` and `write` run without asking. | `--approval-mode write`. |
| Full access | Everything runs; approvals Koko grants automatically are still recorded by the daemon. | `--approval-mode yolo`. |
| Auto | Refused. | Refused. |

Auto is not offered because neither flavor has a reviewer Koko can hold to
account: Pi's hook can only ask or allow, and OMP's tiers are ask, write, or
yolo. Mapping Auto to any of those would either ask about everything (not
Auto) or allow everything (Full access under a safer name), so the mode is
refused at probe, spawn, and mode switch with a sentence naming the modes
that do work. Test: `maps_modes_and_decisions_without_auto`.

Fail-closed rules, in order of how badly breaking them hurts:

- Handshake: no prompt is sent until Pi advertises the versioned sentinel
  command (`koko-extension`, source `extension`, description naming protocol
  1) in `get_commands`. For OMP with a tool bridge, every configured bridge
  tool must appear in `get_state.dumpTools`. A load error therefore stops
  the session instead of silently widening permissions. Tests:
  `handshake_requires_the_versioned_extension_command`,
  `omp_handshake_requires_every_configured_bridge_tool`.
- If the bundled extension itself errors mid-session, the child is killed:
  a broken approval hook must never leave a live unrestricted Pi behind.
  Other extensions' errors stay notices.
- Unknown or missing mode configuration normalizes to Supervised, in both
  the driver and the extension. Mode switches clear exact-call grants, and
  an approval answered after a mode change blocks instead of restoring a
  cleared grant. Tests: "mode changes clear exact grants and accept edits
  without prompting", "an approval from an older mode cannot restore a
  cleared grant" (extension harness).
- "Always allow" grants the exact call only (tool name plus canonicalized
  input), bounded to 256 grants with oldest-first eviction, cleared on mode
  change and session shutdown. Denial, cancellation, an unencodable
  request, missing RPC UI, and any exception in the hook all block the tool.
  Tests: "supervised gates shell and remembers only an exact always grant",
  "exact-call grant cache stays bounded", "denial and cancellation block the
  tool", "approval bridge failures block the tool".
- Reserved bridge markers (permission and app-tool requests) that are
  malformed, oversized, wrong-version, or name an unlisted tool are
  cancelled, never shown as ordinary dialogs. Test:
  `malformed_reserved_markers_fail_closed`,
  `parses_structured_permission_and_app_tool_markers`.
- Pending approvals are capped (64), a reused dialog id cannot be withdrawn
  by an older dialog's timeout, `timeout: 0` means no deadline, and a
  response after Stop is rejected while withdrawal owns the cancellation.
  Tests: `dialogs_waiting_for_event_capacity_cannot_register_after_stop`,
  `an_old_timeout_cannot_withdraw_a_reused_dialog_id`,
  `permission_response_after_stop_is_rejected_and_withdrawal_owns_cancellation`,
  `a_dialog_timeout_of_zero_means_no_timeout`.
- Coordinator restriction is enforced in the hook, not by prompt text: only
  configured app tools, optionally read-only built-ins, and MCP tools whose
  provenance in Pi's registry names an allowed server may run. Provenance
  comes from the registry, never from a model-supplied name prefix. Denied
  tools block by name. Tests: "coordinator policy blocks third-party
  extension tools", "Coordinator permits only MCP tools owned by allowed
  servers", `a_lead_may_keep_read_only_builtins_only_while_enforced`.
- Pi mode switches apply in place through the extension's mode command;
  OMP's approval tier is fixed at launch, so a switch is refused and the
  daemon respawns. The internal sentinel and mode commands are hidden from
  the command list shown to clients.

## App tools

The allowlist is fixed in both halves and must match exactly
(`rust_and_typescript_allow_lists_match_and_daemon_owns_app_tool_deadlines`):
54 names, from `koko_thread_context` through
`koko_coordinator_propose_settings`, covering thread context and diff, file
and terminal reads, HTML preview and publish, thread search/read/send/rename,
schedule proposal, agent delegation and status, pending questions, computer
and browser use, notes, tasks, secret and login requests, asking the user, permission
requests, terminal runs, picks, Git, and coordinator proposals. The full
list is `APP_TOOL_NAMES` in `extension.rs`; adding a tool means adding it in
both files and in the daemon bridge, or it will not register.

- Without a configured bridge, Pi gets the 7 default read-only tools
  (`koko_thread_context`, `koko_workspace_diff`, `koko_read_file`,
  `koko_list_files`, `koko_runtime_tasks`, `koko_list_terminals`,
  `koko_read_terminal`) with schemas bundled in the extension. With a
  bridge, exactly the bridge's effective definitions that are on the
  allowlist are passed, with no prompt guidance smuggled into descriptions.
  OMP gets the extension only when a bridge is configured. Tests:
  `configured_app_tools_include_only_effective_supported_bridge_names`,
  `configure_passes_exact_effective_tool_definitions_without_prompt_guidance`,
  "native Koko tools are exposed only for a configured bridge",
  "configured bridge rejects names that the daemon bridge cannot serve".
- Thread scoping is structural: tools are registered in this session's Pi
  process, requests travel over this session's UI channel, and the driver
  accepts a request only while this thread's turn is active, not aborted,
  and not closed, for a name this session configured, at most 16 pending.
  A result that arrives for a finished or superseded turn is cancelled
  instead of delivered. There is no cross-thread routing to get wrong.
- The daemon owns app-tool deadlines, including time on a person's card;
  neither the extension nor the driver mirrors a timer that could discard a
  still-live card. Test:
  `app_cards_survive_two_minutes_and_only_daemon_answers_or_stop_finish_them`,
  "human waits and approvals leave deadlines to Koko".
- Arguments are capped at 768 KiB in both halves; oversized or malformed
  requests fail closed. HTML tools keep their schemas and rendering time.
  Tests: `html_tools_are_forwarded_and_their_requests_are_accepted`,
  `html_markers_accept_supported_sources_and_exact_escaped_argument_budget`,
  "configured HTML tools retain schemas, route requests, and allow rendering
  time".
- The tool set is fixed at spawn. There is no re-registration or rotation
  path in the driver: a changed bridge means a respawned session, and a
  tool that cannot join an already-running session simply is not there
  until then. Do not add a silent partial-registration path; if rotation is
  ever implemented, it needs its own tests here first.
- The guide and coordinator role travel in the system prompt every turn,
  byte-identical, with a durable history marker added once; a guide-only
  session gets no history marker. Tests:
  `configure_delivers_the_guide_before_a_coordinator_role`,
  "coordinator system prefix stays stable while its history marker is added
  once", "a guide-only session repeats the guide in the system prompt
  without a history message", "saved coordinator sessions backfill only when
  the durable marker is absent", "routing guidance does not change
  supervised tool permissions".

## Extension UI

- Dialog primitives (`select`, `confirm`, `input`, `editor`) bridge onto the
  pending user-input flow as permission-shaped requests the daemon renders
  as cards; answers return as `extension_ui_response`. OMP's approval asks
  (`Allow tool: ...` selects) become real permission requests. Tests:
  `extension_dialogs_round_trip_for_pi_and_omp`.
- `notify` becomes a notice at its level. Everything else, including
  terminal-only chrome such as status lines, working messages, and title
  changes, is ignored: it never becomes a transcript row. Session title and
  effort metadata arrive on their own frames (`session_info_update`,
  `config_update`) and are metadata, not messages.
- Selected skills: Koko prefixes every selected skill; Pi expands only the
  first, so the extension inlines the rest as skill blocks and reports an
  unreadable skill without leaking its path. Tests: "every selected skill
  reaches the model, not only the leading one", "an unreadable skill is
  reported without its path", `pi_and_omp_use_their_native_skill_command_prefix`.

## Lifecycle guarantees

The prompt owns the turn. Retries, compaction, and queued continuations
inside Pi are part of the same turn; per-attempt end events are not
settlement, and the driver publishes exactly one terminal event per turn.

| Guarantee | How it holds | Test |
| :--- | :--- | :--- |
| A dispatched prompt whose run has not committed is still live. | The turn is marked active and prompt-pending at admission, before `agent_start`; settlement requires the prompt acknowledgement plus a verified idle state. Concurrent dispatch waits on the command gate and then sees the active turn. | `runless_prompt_waits_for_dialog_and_idle_ack_before_completing`, `omp_agent_ack_waits_for_agent_start` |
| An interrupt in the preflight gap is deferred, not lost. | Stop sets the aborted flag and bumps the admission revision; when `agent_start` commits the run, cancellation fires again at once. A stopped prompt's rejection settles as interrupted, not as a delivery failure. | `stop_during_prompt_preflight_clears_queue_and_reaborts_a_late_run`, `stopped_prompt_rejection_settles_as_interrupted_instead_of_delivery_failure` |
| Stop cancels backoff and queued continuations before drainage. | Cancel sends `clear_queue`, `abort_retry`, and `abort` as independent writes, because `abort` may wait for work whose completion needs the other two. Nothing restarts after abort. Unread queued steers are quoted back in a notice (user's words, capped, newest kept). | `the_notice_for_unread_steers_quotes_what_the_user_sent`, `a_count_that_does_not_match_the_log_still_quotes_what_pi_cleared`, `the_notice_is_capped_and_counts_what_it_cannot_quote`, `nothing_queued_or_an_old_pi_stays_quiet` |
| Retry success clears a transient error; exhaustion fails the turn. | `auto_retry_start`/`auto_retry_end` flip the retrying flag and clear or set the turn error; settlement waits out backoff. The start notice shows the reported attempt and wait (`attempt`, `maxAttempts`, `delayMs`) with the provider error clipped to one line, and carries the same fields for the client countdown; a frame missing the attempt or delay keeps the plain notice. | `retry_success_clears_a_transient_error_but_exhaustion_fails_the_turn`, `retry_backoff_after_agent_settled_invalidates_an_idle_probe`, `a_retry_notice_shows_the_attempt_and_the_wait_or_stays_plain` |
| Compaction never eats a prompt. | A prompt admitted while Pi compacts waits (up to 600 s for the whole send, one deadline across waits) outside the gate; a prompt Pi rejects for racing compaction is resent once when compaction ends. Stop or close ends the wait without sending. A lost `compaction_end` is given up on once, at the deadline, for the whole send. | `a_prompt_waits_for_compaction_that_started_after_the_last_turn`, `a_prompt_rejected_by_compaction_is_sent_again_when_it_ends`, `compaction_that_begins_between_the_wait_and_the_prompt_is_not_forgotten`, `a_lost_compaction_end_is_given_up_on_once_and_for_the_whole_send`, `stop_alone_ends_the_wait_for_compaction_without_sending_the_prompt`, `stop_while_the_resent_prompt_waits_for_the_gate_sends_nothing`, `closing_the_session_ends_the_wait_for_compaction`, `nothing_waits_behind_a_prompt_rejected_for_compaction` |
| Late compaction or retry invalidates an idle probe. | Settlement re-verifies streaming, compacting, pending messages, retrying, and the activity revision after the anchor read; any change restarts verification. An unverifiable finish kills the child and fails plainly. | `late_compaction_invalidates_the_first_idle_probe_after_agent_settled`, `compaction_start_after_idle_probe_still_blocks_terminalization` |
| Manual compaction is its own turn. | The `compact` response is authoritative even without lifecycle frames; a rejected compaction returns one delivery error and no completion. OMP `handoff` emits one compaction notice, only on success. | `manual_compaction_waits_for_native_response_for_both_flavors`, `rejected_compaction_returns_one_delivery_error_without_native_completion`, `omp_handoff_emits_one_compaction_notice_only_on_success` |
| Stop during initialization cancels admission. | Waiting prompts and compactions observe the admission revision and settle as interrupted; a new prompt after a cancelled admission still works. | `stop_during_initialization_cancels_a_waiting_prompt_admission`, `stop_during_initialization_cancels_a_waiting_compaction_admission`, `stop_cancels_an_admission_waiting_for_the_command_gate`, `a_new_prompt_after_a_cancelled_admission_is_still_allowed` |
| Tool output streaming is append-only and bounded. | Cumulative snapshots stream only extending prefixes (128 KiB preview cap, 256 active tools); the final output stays authoritative. Nested calls keep their parent id. | `cumulative_tool_output_emits_only_extensions_and_keeps_final_output_authoritative`, `tools_called_through_another_tool_nest_under_their_caller` |
| Rewind forks at the turn's first user entry. | The anchor is the first user entry after the previous turn's baseline, however many steers followed. A turn from a session the thread left is refused before forking. | `a_turn_starts_at_the_first_user_entry_after_the_previous_turn`, `rewinding_a_turn_that_had_a_steer_drops_from_its_first_prompt`, `rewinding_to_a_turn_of_a_session_the_thread_left_is_refused_before_forking`, `rewinding_to_a_turn_of_this_session_still_forks`, `a_session_an_extension_switched_to_becomes_the_threads_session` |
| OMP background work settles exactly once. | Async bash jobs and subagents are tracked by job id; live and reconciled deliveries of the same result emit one completion, and turn end settles what OMP no longer runs. | `omp_async_result_completes_an_auto_backgrounded_bash_task_once`, `omp_turn_end_settles_jobs_omp_no_longer_runs`, `omp_async_bash_without_job_id_is_pending_and_reconciles_at_turn_end`, `omp_async_result_reports_timeouts_and_exit_codes_as_failed` |

Close withdraws pending approvals and app-tool requests, cancels native
work, and closes the child; process exit withdraws requests, fails pending
calls, and reports the exit code. Neither path replays a prompt.

## Platform notes

- Unix: staged extension and overlay files are private by mode; the model
  probe runs in its own process group so timeouts stop extension
  descendants. Windows: no mode bits, temp ACLs apply; children spawn
  without a console window. The probe's descendant cleanup and several
  fixture tests are Unix-only, so Windows behavior rests on CI.
- Path case in trust checks follows the platform (case-insensitive on
  Windows), matching how Pi records `trust.json`.

## Known limits, stated plainly

- No tool rotation or mid-session re-registration (see App tools).
- No capacity or catalog persistence across daemon restarts; discovery is
  live or empty, and a bad catalog mid-session is Pi's to report through
  the running session, not something the driver repairs.
- Account isolation is only as strong as the environment the daemon hands
  the driver; the driver adds no scrubbing of its own beyond bridge
  variables.
