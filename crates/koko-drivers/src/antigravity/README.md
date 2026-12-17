# Antigravity dual-path parity bar

Maintainer contract for the Antigravity driver in `../antigravity.rs` and
this directory. User setup lives in the
[guide](../../../../GUIDE.md#antigravity); this document records what each
transport must preserve, so a change on one path cannot silently break
recovery or weaken a permission boundary on the other. Every row names the
transport it applies to and the test that covers it today. A row whose test
disappears is a contract change, not a cleanup.

Verified against `main` at `e3c5f568` (0.2.10).

## The two transports

| | ACP (`acp.rs`) | Print (`-p`, `../antigravity.rs` + `stream.rs`) |
| :--- | :--- | :--- |
| Process shape | One long-lived `agy acp` per session, a flavor of the shared ACP client | Lazy handle; one `agy -p=` process per turn, prompt as one NDJSON line on stdin, stdin closed |
| Available when | `agy` 1.5.0 or later and `agy acp` answers `initialize` | Always, as the fallback; forced by `KOKO_ANTIGRAVITY_PRINT_MODE=1` in the Antigravity environment |
| Permission modes | All four, plus native Plan turns | Full access only (`--dangerously-skip-permissions`) |
| Steering | A prompt during a turn carries the turn on | Refused; a second message during a turn is an error, the daemon queues |
| Named accounts | Yes, through `--gemini-dir` | Never; print cannot reach a named profile |
| Title one-shots | Never | Always (plan mode, scratch folder, conversation cleaned up) |

Selection rules that must not drift:

- The ACP check is `initialize` only: it never opens a conversation or a
  browser. A success holds for that binary and version; a failure holds for
  five minutes, is rechecked at once when a mode only ACP can run is
  requested, and nothing holds across a daemon restart. Tests:
  `agy_1_5_runs_on_acp_and_takes_every_mode`,
  `an_acp_check_holds_for_its_version_and_a_failure_only_for_a_while`,
  `a_failed_acp_check_is_retried_for_a_mode_only_acp_runs_and_for_a_new_agy_version`,
  `an_older_agy_or_print_mode_keeps_the_print_driver`.
- If `agy acp` fails to start for a Full access session, print takes over as
  if ACP had never been there. For any other mode, and for any named
  account, the failure is reported instead: falling back would either widen
  permissions or run on the machine's own login. Test:
  `an_acp_that_does_not_start_hands_full_access_to_print`,
  `a_named_account_runs_on_its_own_profile_and_never_on_print`,
  `spawn_refuses_what_agy_cannot_do`, `only_full_access_is_accepted_everywhere`.
- Refusals say which case it is: too old (update), forced print (remove the
  variable or choose Full access), or ACP did not start (retry). A mode that
  cannot run is never silently upgraded to Full access.
- `agy` older than 1.4.11 is unavailable entirely. Every `agy` Koko starts
  runs with its background updater disabled, so limit and model checks never
  flash a console window on Windows; `agy update` still updates it.
- Fork and rewind are unsupported on both paths; rewind restores the
  workspace only. Antigravity cannot lead a project on either path, because
  Koko cannot narrow its tool set to a coordinator's subset.

## Parity table

Both transports reach the same conversations: ACP resumes a print
conversation and the other way round, and imported history uses the same
tool naming and ids as live cards. Rows marked Both must behave the same
from the user's side of the transcript even though the wire differs.

| Behavior | Path | Covering test |
| :--- | :--- | :--- |
| A turn streams text, binds its conversation id, and completes once with usage | Both | `a_text_turn_streams_binds_and_completes_with_step_usage`; ACP prompt usage mapping in `acp_tests.rs` |
| Usage accounting: per-turn, never cumulative; output already counts thinking; cache reads counted apart, cache writes capped at the input they are part of | Both | `tool_steps_become_cards_and_cumulative_result_usage_is_ignored`, `cache_writes_are_capped_at_the_input_they_are_part_of` |
| The result text is authoritative over streamed text | Print | `the_result_text_is_authoritative` |
| Thinking-signature recovery: a poisoned saved thinking block drops the conversation id so the next turn starts fresh instead of failing forever, and the guide is offered again | Print | `a_poisoned_thinking_signature_drops_the_conversation_id_for_the_next_turn`, `invalid_thinking_signature_is_detected_and_poisons_the_mapper` |
| Error classification: recorded errors fail the turn in the same words on both paths; an earlier turn's repeated error does not fail a turn that answered; a tool error step alone does not fail the turn; failures say what to do next | Both | `agys_recorded_errors_fail_the_turn_as_print_words_them`, `an_earlier_turns_error_repeated_after_an_answer_does_not_fail_the_turn`, `a_tool_step_that_ends_in_error_still_completes_with_the_error_text`, `a_failed_turn_with_an_error_step_still_fails`, `failures_say_what_to_do_next`, `friendly_error_does_not_blame_sign_in_for_runtime_crashes` |
| Exhausted quota says when it resets | Both | `an_exhausted_quota_says_when_it_resets` |
| Tool naming: agy's own names map through one table to Koko names, original parameters kept, thin inputs borrow arguments from the transcript, agy reading its own MCP schema cache shows nothing | Both | `tool_names_and_inputs_are_normalised_with_the_original_kept`, `a_koko_tool_call_is_named_like_the_other_harnesses_name_it`, `agys_tool_names_and_prompt_usage_survive_acps_types`, `a_thin_call_borrows_arguments_from_the_transcript_without_failing`, `agy_reading_its_own_mcp_schema_shows_nothing`, `mcp_calls_read_as_their_tool_and_schema_reads_stay_hidden` |
| Tool results read the same, including a result that only reports done and a warning before a call | Both | `tool_results_read_as_print_reads_them`, `a_tool_that_only_reports_done_still_gets_its_start`, `a_warning_before_a_tool_call_shows_before_its_card`, `a_reply_after_a_tools_error_step_shows_once_in_order` |
| Edit diffs show at real file lines; a cut, ambiguous, or unreadable snippet stays a snippet or is omitted, and files outside the workspace are never read to locate an edit | Both (ACP locates live, import locates from history) | `an_edit_shows_at_its_real_lines`, `a_located_edit_gets_its_real_lines`, `a_cut_or_uncertain_edit_is_omitted`, `an_ambiguous_missing_or_unread_snippet_stays_a_snippet`, `a_file_outside_the_workspace_is_never_read` |
| Guide and skills: the guide reaches the agent once, never advertises a tool the session cannot call, waits behind a leading slash command, and is kept for the retry after a failed first turn; a resumed conversation that already holds it gets nothing | Both (ACP system-prompt append when offered, else first prompt; print first prompt) | `the_guide_goes_in_the_system_prompt_once_and_the_bridge_only_in_the_environment`, `a_failed_first_turn_keeps_the_guide_for_the_retry`, `a_resumed_session_sends_the_guide_only_when_the_conversation_lacks_it` |
| Koko's tools reach agy through one global `koko mcp-bridge` entry; the session endpoint and credential travel in the process environment, never on the command line, and no second session server duplicates the tool list | Both | `the_bridge_endpoint_travels_in_the_environment_not_on_the_command_line` |
| Permission modes map to enforceable behavior or refuse (see Permissions) | Both | `every_mode_runs_in_default_but_auto_runs_agys_own_review_when_offered`, `full_access_and_accept_edits_answer_without_a_card_where_they_should`, `supervised_asks_and_shows_the_call_as_print_names_it`, `auto_runs_agys_own_review_only_when_the_session_offers_it` |
| Model and effort: tier slugs group into one row with efforts; the effort picks the tier; an effort with no tier keeps the held tier; switches during a turn apply to the next prompt | Both | `tiers_of_one_model_become_one_row_with_efforts`, `the_effort_picks_the_tier_slug`, `a_tier_slug_runs_as_its_family_at_the_tier_the_effort_picks`, `the_model_and_effort_go_through_config_options_and_switches_wait_for_the_next_prompt`, `models_come_from_the_tab_separated_list` |
| Model lists are per account and survive a failed read from the last good list | Both | `each_account_lists_its_own_models`, `accounts_keep_their_own_agy_answers_and_pauses`, `probe_lists_models_and_checks_the_version` |
| Titles: one-shots run tool-free in plan mode in a scratch folder and clean up only their own temporary conversation and summary row | Print | `one_shot_answers_from_the_result_in_plan_mode`, `one_shot_cleans_up_its_temporary_conversation_and_leaves_others_alone`, `one_shot_cleanup_only_deletes_summary_rows_for_its_scratch_workspace`, `one_shot_cleans_up_summary_row_with_no_workspace` |
| Login and quota reads never open a browser, never read a token, and pause instead of repeating (see Login, quota, and tokens) | Both | `a_signed_out_agy_is_not_asked_again_right_away_and_opens_no_browser`, `a_usage_that_asks_to_sign_in_opens_no_browser_and_is_not_repeated_for_the_same_login`, `read_account_usage_never_opens_locked_credential_files_and_makes_no_http_calls`, `read_account_usage_handles_missing_binary_without_reading_token_files` |
| Session import: main conversations only, sub-agents skipped, truncated fields read from the full transcript, store read from a private copy and never written | Both (same store) | `the_list_skips_subagents_and_finds_each_conversations_folder`, `a_transcript_becomes_turns_tool_cards_and_notices`, `truncated_content_is_read_from_the_full_transcript`, `reading_never_touches_the_antigravity_folder`, `no_store_is_an_empty_list_and_an_unfinished_last_line_means_in_use` |
| Images and audio in a prompt reach the agent (ACP content blocks; print saves files in the session scratch folder and names their paths, size-capped) | Both | `a_prompt_flattens_parts_and_saves_images_in_the_scratch_folder`, streamed media placeholder test in `tests.rs` |
| Interrupt ends the turn as interrupted and frees the session; a process that ignores SIGINT is escalated | Both | `interrupt_sends_sigint_and_ends_the_turn_as_interrupted`, `a_process_that_ignores_sigint_is_escalated_to_a_stop`, `an_interrupted_result_ends_the_turn_as_interrupted`, `stop_cancels_the_prompt_and_its_command` |
| A crash mid-turn fails plainly and ends the session for a respawn; no prompt is replayed | Both | `a_crash_mid_turn_fails_it_plainly_and_ends_the_session_for_a_respawn` |
| Unknown stream events and step types are captured as bounded diagnostics, not dropped, and do not affect the turn | Print | `unknown_stream_events_and_step_types_are_captured_not_dropped` |
| Commands advertised are only the ones the path supports | Both | `print_mode_advertises_only_supported_commands` |

## ACP-only behaviors

- Steering: a prompt sent while one runs carries the turn on; the first
  prompt answers at once and both prompts count. Test:
  `a_steer_carries_the_turn_on_and_both_prompts_count`. Print refuses the
  second message instead (`a_second_message_during_a_turn_is_refused`).
- Background replies: a backgrounded command outlives its prompt, holds the
  turn until agy's own reply to it, and a reply agy starts by itself is a
  turn of its own. A command whose end never came does not hold the next
  turn. Tests: `a_command_that_outlives_its_prompt_holds_the_turn_until_agys_reply_to_it`,
  `a_reply_agy_starts_by_itself_is_a_turn_of_its_own`,
  `a_command_whose_end_never_came_does_not_hold_the_next_turn`.
- Failure as text: ACP reports an API failure as chat text plus a normal
  end, recorded as an error step in the conversation database. Koko screens
  chunks against new error steps so the failure is shown once, as a problem,
  in print's words; warning-shaped text with no error step is held until
  the turn's outcome decides, then shown once in order. Tests:
  `an_error_agy_reports_as_text_shows_once_and_a_warning_that_isnt_one_still_shows`,
  `an_error_steps_text_is_read_from_its_payload`,
  `steps_after_the_mark_tell_an_error_and_whether_the_model_answered`.
- Native Plan is selected for a Plan turn only when the session advertises
  it; a structured exit-plan request goes through the user-question path.
  Test: `native_plan_is_selected_only_when_the_session_advertises_it`.
- agy's own question arrives as a permission request whose options are the
  answers; it is shown as a question card and never answered by Koko
  itself. Test: `agys_own_question_is_a_question_card`.
- Wire repairs: agy's own tool name and per-turn usage ride in fields the
  ACP types drop, so incoming frames are rewritten to preserve both before
  parsing. Removing the rewrite loses tool naming and usage silently.
- A silent prompt is bounded by the shared ACP watchdog rather than hanging
  the turn forever.

## Permissions

| Koko mode | ACP | Print |
| :--- | :--- | :--- |
| Supervised | agy stays in `default` and asks before commands and edits; Koko shows the card | Refused |
| Accept edits | agy stays in `default`; Koko answers workspace edits itself through the shared path check and asks about the rest | Refused |
| Auto | agy's own `auto` review when the session offers it, with its asks reaching the user; otherwise `default` and asks | Refused |
| Full access | agy stays in `default`; Koko answers every ask itself | `--dangerously-skip-permissions`, no asks exist |

The mode is answered from the live Koko mode on each request, so a mode
switch takes effect without respawning the ACP session. Print's refusal is
the security boundary: with no approval channel, running a restricted mode
there would be Full access under a safer name.

## Named accounts and login isolation

A named account is an agy profile of its own, apart from the machine's
login. agy keeps a Google sign-in in one OS keyring entry shared by every
profile, so isolation needs all three parts; dropping any one can overwrite
the machine's login:

- `--gemini-dir <account home>/.gemini` keeps the whole profile
  (conversations, config, the MCP entry) in the account folder. agy ignores
  `GEMINI_HOME`; do not substitute it.
- File token storage is forced in the account environment
  (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, the legacy name older agy read, and
  an SSH marker for versions that keyed off it), so the login stays a file
  in the profile and never enters the shared keyring. On macOS an SSH
  session alone does not keep a login out of an unlocked Keychain; the
  forced file storage is what protects the machine login there.
- Short runs that have no `--gemini-dir` (`-p` titles and usage, `models`)
  get `HOME` and `USERPROFILE` set to the account home. ACP sessions keep
  the person's own home, so their tools see the person's Git and shell
  setup. Tests: `a_named_account_runs_on_its_own_profile_and_the_machine_login_on_the_default_one`,
  `short_runs_get_the_account_home_and_sessions_keep_the_persons_own`.

Sign-out goes through ACP `logout` on the account's own profile, only when
`initialize` advertises it, and agy removes the login file. Koko cannot sign
out the machine's own login. Test:
`a_named_account_signs_out_through_acps_logout_on_its_own_profile`.

Whether a named sign-in overwrote the machine login is detected from login
storage metadata only: file sizes and times, and keyring item timestamps
read without the secret. On Windows the credential store shows no
modification time without reading the credential, so detection there rests
on files and explicit sign-in events. Test:
`shared_login_mark_detects_metadata_changes_without_reading_secrets`,
`windows_native_agy_usage_reads_limits_and_pauses_signed_out_until_metadata_changes`.

## Login, quota, and tokens

- Koko never reads, opens, or parses agy OAuth tokens, never opens
  credential files, and never calls Google quota endpoints. Quota comes
  from `agy usage --json` (1.5.25 and later) or the older
  `agy -p "/usage"` JSON form. Tests:
  `agy_usage_json_parses_into_the_same_rows`,
  `an_agy_older_than_the_usage_command_is_read_through_the_prompt_command`,
  `limits_come_from_agy_usage_and_reads_that_arrive_together_share_one_process`.
- Reads are cached per account, concurrent reads share one process, and a
  failing or rate-limited read pauses later reads instead of hammering agy.
  Tests: `agy_usage_runs_once_without_a_turn_and_is_reused`,
  `failing_or_rate_limited_agy_usage_pauses_subsequent_reads`,
  `a_failing_agy_usage_reads_as_nothing`.
- Signed out is told from agy's own output, remembered, and not re-asked
  right away; no read opens a browser (older agy runs with do-nothing
  browser openers first on `PATH`). A metadata change or a Koko sign-in
  lifts the pause at once. Tests:
  `a_signed_out_agy_is_told_from_its_output`,
  `a_signed_out_agy_models_is_told_from_its_output`,
  `a_signed_out_agy_is_asked_once_and_remembered_until_a_login_appears`,
  `an_expired_token_reads_the_limits_from_agy_instead_of_going_stale`,
  `a_token_koko_cannot_find_reads_the_limits_from_agy_too`.
- An unused quota window has no reset time; the epoch and the
  read-time-plus-window answers agy gives for one are left out, never shown
  as a date. Tests: `parse_agy_usage_skips_disabled_unknown_and_unstarted_windows`,
  `an_unused_third_party_bucket_has_no_reset_not_a_date_in_1970`.
- No plan name is shown, because no agy command or documented file names
  the account's plan.

## Platform notes

- Windows: home resolution prefers `USERPROFILE` over `HOME`; interrupt
  escalation is a forced stop after the grace period; the background
  updater stays disabled so checks never flash a console; credential
  metadata is limited as noted above; `file://` workspace URIs with drive
  letters (including encoded colons) resolve to drive paths, and a
  non-localhost host to a UNC-style path. Tests: `file_uris_become_paths`,
  `env_home_prefers_platform_home_variable_and_skips_empty`,
  `resolve_usage_home_handles_empty_home_and_platform_precedence`.
- macOS: Keychain timestamps are read as attributes only, without asking
  for the Keychain password; case-insensitive disk spelling is normalized
  so one repository is not split into several projects.
- Linux: Secret Service item times are read without the secret, locked
  items included; an SSH session already prefers file token storage, and
  the forced setting covers the rest.
- The binary is found where its installer puts it on each platform. Test:
  `agy_is_found_where_its_installer_puts_it`.

## Known limits, stated plainly

- Print mode is Full access only, cannot steer, cannot run named accounts,
  and starts a process per turn. It stays because it is the fallback when
  ACP cannot start and the only path older agy offers; do not let it rot,
  and do not widen it.
- Thinking-signature recovery exists on print, where the conversation id
  is Koko's to drop. On ACP the session owns the conversation; a poisoned
  conversation there surfaces as a classified failure, not a silent fresh
  start.
- Neither path can fork, rewind the conversation, or lead a project.
