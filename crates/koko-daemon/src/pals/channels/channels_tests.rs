use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use koko_protocol::{
    PalChannelAudience, PalChannelGroupReplies, PalChannelProvider, PalChannelSecretState, PalChannelStatus, PalChannelsCreateParams,
    PalChannelsUpdateParams, PalsCreateParams,
};
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::supervisor::{self, Backoff, Host};
use super::*;
use crate::pal_memory::MemoryToolContext;
use crate::pals::LinkRole;

// ---- fixtures ----

fn bot() -> BotIdentity {
    BotIdentity { user_id: "900".into(), display_name: "@kokopal_bot".into(), handle: Some("kokopal_bot".into()) }
}

fn row(provider: PalChannelProvider) -> ChannelRow {
    let now = Utc::now();
    ChannelRow {
        id: uuid::Uuid::now_v7(),
        pal_id: uuid::Uuid::now_v7(),
        provider,
        label: "Test".into(),
        enabled: true,
        owner_user_ids: vec!["111".into()],
        audience: PalChannelAudience::Owner,
        allowed_user_ids: Vec::new(),
        allowed_chat_ids: Vec::new(),
        group_replies: PalChannelGroupReplies::Mentioned,
        guest_access: Default::default(),
        guest_memory: false,
        guest_reply_limit: 2,
        created_at: now,
        updated_at: now,
    }
}

fn message(kind: ChatKind, sender: &str, chat: &str) -> InboundMessage {
    InboundMessage {
        provider: PalChannelProvider::Telegram,
        message_key: format!("{chat}:1"),
        kind,
        chat_id: chat.into(),
        thread_id: None,
        chat_name: (kind == ChatKind::Group).then(|| "Family".to_owned()),
        sender_id: sender.into(),
        sender_name: "Sam".into(),
        text: "hello".into(),
        addressed: false,
        quoted: None,
        attachments: Vec::new(),
        reply: ReplyTarget { chat_id: chat.into(), thread: None, reply_to: None },
    }
}

fn telegram_token() -> String {
    format!("123456:{}", "ab".repeat(15))
}

// ---- Telegram ----

#[test]
fn telegram_parses_a_direct_message() {
    let update = json!({
        "update_id": 41,
        "message": {
            "message_id": 7, "date": 1_700_000_000,
            "from": {"id": 111, "is_bot": false, "first_name": "Ef", "last_name": "Day", "username": "ef"},
            "chat": {"id": 111, "type": "private", "first_name": "Ef"},
            "text": "remind me what we decided"
        }
    });
    let parsed = telegram::parse_update(&update, &bot(), 1_700_000_010).unwrap();
    assert_eq!(parsed.kind, ChatKind::Direct);
    assert_eq!(parsed.message_key, "111:7");
    assert_eq!(parsed.sender_id, "111");
    assert_eq!(parsed.sender_name, "Ef Day");
    assert_eq!(parsed.text, "remind me what we decided");
    assert!(!parsed.addressed);
    assert_eq!(parsed.reply, ReplyTarget { chat_id: "111".into(), thread: None, reply_to: None });
}

#[test]
fn telegram_finds_mentions_by_handle_and_reply_and_strips_them() {
    // "héllo" has an accented letter before the mention, to check UTF-16 offsets.
    let update = json!({
        "update_id": 42,
        "message": {
            "message_id": 9, "date": 1_700_000_000, "is_topic_message": true, "message_thread_id": 5,
            "from": {"id": 222, "is_bot": false, "first_name": "Sam"},
            "chat": {"id": -100_123, "type": "supergroup", "title": "Family"},
            "text": "héllo 😀 @KokoPal_Bot what's up",
            "entities": [{"type": "mention", "offset": 9, "length": 12}]
        }
    });
    let parsed = telegram::parse_update(&update, &bot(), 1_700_000_000).unwrap();
    assert_eq!(parsed.kind, ChatKind::Group);
    assert!(parsed.addressed);
    assert_eq!(parsed.text, "héllo 😀 what's up");
    assert_eq!(parsed.chat_name.as_deref(), Some("Family"));
    assert_eq!(parsed.thread_id.as_deref(), Some("5"));
    assert_eq!(parsed.reply, ReplyTarget { chat_id: "-100123".into(), thread: Some("5".into()), reply_to: Some("9".into()) });

    let reply = json!({
        "update_id": 43,
        "message": {
            "message_id": 10, "date": 1_700_000_000,
            "from": {"id": 222, "is_bot": false, "first_name": "Sam"},
            "chat": {"id": -100_123, "type": "group", "title": "Family"},
            "text": "and tomorrow?",
            "reply_to_message": {"message_id": 8, "from": {"id": 900, "is_bot": true, "first_name": "Koko"}, "text": "Sunny today."}
        }
    });
    let parsed = telegram::parse_update(&reply, &bot(), 1_700_000_000).unwrap();
    assert!(parsed.addressed);
    assert_eq!(parsed.quoted, Some(Quoted { author: "Koko".into(), text: "Sunny today.".into() }));
}

#[test]
fn telegram_skips_bots_stale_messages_channels_and_edits() {
    let base = |from_bot: bool, date: i64, chat_type: &str| {
        json!({"update_id": 1, "message": {
            "message_id": 1, "date": date, "from": {"id": 5, "is_bot": from_bot, "first_name": "X"},
            "chat": {"id": 5, "type": chat_type}, "text": "hi"
        }})
    };
    assert!(telegram::parse_update(&base(true, 100, "private"), &bot(), 100).is_none());
    assert!(telegram::parse_update(&base(false, 100, "private"), &bot(), 100 + 31 * 60).is_none());
    assert!(telegram::parse_update(&base(false, 100, "channel"), &bot(), 100).is_none());
    assert!(telegram::parse_update(&json!({"update_id": 2, "edited_message": {}}), &bot(), 100).is_none());
}

#[test]
fn telegram_photos_become_attachments_and_offsets_advance() {
    let update = json!({"update_id": 77, "message": {
        "message_id": 3, "date": 10, "from": {"id": 111, "first_name": "Ef"}, "chat": {"id": 111, "type": "private"},
        "caption": "look", "photo": [{"file_id": "small", "file_size": 10}, {"file_id": "large", "file_size": 2000}]
    }});
    let parsed = telegram::parse_update(&update, &bot(), 10).unwrap();
    assert_eq!(parsed.text, "look");
    assert_eq!(parsed.attachments.len(), 1);
    assert_eq!(parsed.attachments[0].source, "large");
    assert!(parsed.attachments[0].is_image());
    let updates = vec![json!({"update_id": 77}), json!({"update_id": 75})];
    assert_eq!(telegram::next_offset(None, &updates), Some(78));
    assert_eq!(telegram::next_offset(Some(90), &updates), Some(90));
    assert_eq!(telegram::next_offset(Some(5), &[]), Some(5));
}

#[test]
fn telegram_checks_the_connection_immediately_then_long_polls_even_after_an_empty_batch() {
    let first = telegram::poll_body(false, None);
    assert_eq!(first, json!({ "timeout": 0, "allowed_updates": ["message"] }));
    let idle = telegram::poll_body(true, None);
    assert_eq!(idle["timeout"], 50);
    assert!(idle.get("offset").is_none());
    let resumed = telegram::poll_body(true, Some(78));
    assert_eq!(resumed, json!({ "timeout": 50, "allowed_updates": ["message"], "offset": 78 }));
}

#[test]
fn telegram_send_body_and_errors() {
    let body = telegram::send_body(&ReplyTarget { chat_id: "-100".into(), thread: Some("5".into()), reply_to: Some("9".into()) }, "hi");
    assert_eq!(body["chat_id"], json!("-100"));
    assert_eq!(body["message_thread_id"], json!(5));
    assert_eq!(body["reply_parameters"]["message_id"], json!(9));
    let auth = telegram::result(StatusCode::UNAUTHORIZED, json!({"ok": false, "error_code": 401, "description": "Unauthorized"}));
    assert!(auth.unwrap_err().is_fatal());
    let hook = telegram::result(
        StatusCode::CONFLICT,
        json!({"ok": false, "description": "Conflict: can't use getUpdates method while webhook is active"}),
    );
    assert_eq!(hook.unwrap_err().kind, ChannelErrorKind::Setup);
    let other =
        telegram::result(StatusCode::CONFLICT, json!({"ok": false, "description": "Conflict: terminated by other getUpdates request"}));
    assert_eq!(other.unwrap_err().kind, ChannelErrorKind::Transient);
    assert_eq!(telegram::result(StatusCode::OK, json!({"ok": true, "result": [1]})).unwrap(), json!([1]));
}

// ---- Discord ----

fn discord_bot() -> BotIdentity {
    BotIdentity { user_id: "8001".into(), display_name: "Koko".into(), handle: None }
}

#[test]
fn discord_parses_guild_mentions_and_dms() {
    let names = std::collections::HashMap::from([("300".to_owned(), "general".to_owned())]);
    let guild = json!({
        "id": "5001", "type": 0, "channel_id": "300", "guild_id": "200",
        "author": {"id": "222", "username": "sam", "global_name": "Sam"},
        "member": {"nick": "Sammy"},
        "content": "<@8001> plan the trip",
        "mentions": [{"id": "8001", "username": "koko"}],
        "attachments": [{"id": "1", "filename": "map.png", "content_type": "image/png", "size": 1234, "url": "https://cdn.discordapp.com/attachments/1/map.png"}]
    });
    let parsed = discord::parse_message(&guild, &discord_bot(), &names).unwrap();
    assert_eq!(parsed.kind, ChatKind::Group);
    assert!(parsed.addressed);
    assert_eq!(parsed.text, "plan the trip");
    assert_eq!(parsed.sender_name, "Sammy");
    assert_eq!(parsed.chat_name.as_deref(), Some("#general"));
    assert_eq!(parsed.attachments[0].media_type, "image/png");
    assert_eq!(parsed.reply.reply_to.as_deref(), Some("5001"));

    let dm = json!({"id": "5002", "channel_id": "400", "author": {"id": "111", "username": "ef"}, "content": "hi"});
    let parsed = discord::parse_message(&dm, &discord_bot(), &names).unwrap();
    assert_eq!(parsed.kind, ChatKind::Direct);
    assert_eq!(parsed.reply.reply_to, None);

    let reply = json!({
        "id": "5003", "type": 19, "channel_id": "300", "guild_id": "200", "author": {"id": "222", "username": "sam"},
        "content": "really?", "referenced_message": {"author": {"id": "8001", "username": "koko"}, "content": "Yes."}
    });
    assert!(discord::parse_message(&reply, &discord_bot(), &names).unwrap().addressed);

    let from_bot = json!({"id": "5004", "channel_id": "300", "author": {"id": "9", "bot": true}, "content": "beep"});
    assert!(discord::parse_message(&from_bot, &discord_bot(), &names).is_none());
    let join = json!({"id": "5005", "type": 7, "channel_id": "300", "author": {"id": "9"}, "content": ""});
    assert!(discord::parse_message(&join, &discord_bot(), &names).is_none());
}

#[test]
fn discord_gateway_payloads_and_close_codes() {
    assert_eq!(discord::INTENTS, 37_377);
    let token = format!("{}.{}", "MTA".repeat(8), "cd".repeat(10));
    let identify = discord::identify_payload(&token);
    assert_eq!(identify["op"], json!(2));
    assert_eq!(identify["d"]["intents"], json!(37_377));
    let resume =
        discord::resume_payload(&token, &discord::ResumeState { session_id: "abc".into(), url: "wss://resume".into(), seq: Some(42) });
    assert_eq!(resume["op"], json!(6));
    assert_eq!(resume["d"]["seq"], json!(42));
    assert!(matches!(discord::close_action(4004), discord::CloseAction::Stop(error) if error.kind == ChannelErrorKind::Auth));
    assert!(matches!(discord::close_action(4014), discord::CloseAction::Stop(error) if error.message.contains("Message Content")));
    assert_eq!(discord::close_action(4009), discord::CloseAction::Fresh);
    assert_eq!(discord::close_action(1006), discord::CloseAction::Resume);
    let body = discord::send_body(&ReplyTarget { chat_id: "300".into(), thread: None, reply_to: Some("5001".into()) }, "@everyone hi");
    assert_eq!(body["allowed_mentions"]["parse"], json!([]));
    assert_eq!(body["message_reference"]["message_id"], json!("5001"));
    assert!(discord::rest_result(StatusCode::UNAUTHORIZED, Value::Null).unwrap_err().is_fatal());
}

// ---- Slack ----

fn slack_bot() -> BotIdentity {
    BotIdentity { user_id: "UBOT".into(), display_name: "koko".into(), handle: None }
}

#[test]
fn slack_frames_are_acknowledged_and_parsed() {
    assert_eq!(slack::parse_frame(r#"{"type":"hello","num_connections":1}"#), slack::Frame::Hello);
    assert_eq!(slack::parse_frame(r#"{"type":"disconnect","reason":"refresh_requested"}"#), slack::Frame::Refresh);
    assert_eq!(slack::parse_frame(r#"{"type":"disconnect","reason":"link_disabled"}"#), slack::Frame::Disabled);
    let envelope = json!({
        "envelope_id": "env-1", "type": "events_api", "accepts_response_payload": false,
        "payload": {"type": "event_callback", "event": {
            "type": "message", "channel": "C1", "channel_type": "channel", "user": "U2",
            "text": "<@UBOT> summarize this thread", "ts": "1700000000.000100", "thread_ts": "1700000000.000001"
        }}
    })
    .to_string();
    let slack::Frame::Envelope { envelope_id, event } = slack::parse_frame(&envelope) else { panic!("not an envelope") };
    assert_eq!(slack::ack(&envelope_id), json!({"envelope_id": "env-1"}));
    let parsed = slack::parse_event(&event.unwrap(), &slack_bot()).unwrap();
    assert_eq!(parsed.kind, ChatKind::Group);
    assert!(parsed.addressed);
    assert_eq!(parsed.text, "summarize this thread");
    assert_eq!(parsed.message_key, "C1:1700000000.000100");
    assert_eq!(parsed.thread_id.as_deref(), Some("1700000000.000001"));
    assert_eq!(parsed.reply.thread.as_deref(), Some("1700000000.000001"));
    // Interactive envelopes are acknowledged but carry no message.
    let other = slack::parse_frame(r#"{"envelope_id":"env-2","type":"interactive","payload":{}}"#);
    assert_eq!(other, slack::Frame::Envelope { envelope_id: "env-2".into(), event: None });
}

#[test]
fn slack_skips_bots_edits_and_reads_direct_messages() {
    let dm = json!({"type": "message", "channel": "D1", "channel_type": "im", "user": "U2", "text": "hi", "ts": "1.2"});
    let parsed = slack::parse_event(&dm, &slack_bot()).unwrap();
    assert_eq!(parsed.kind, ChatKind::Direct);
    assert_eq!(parsed.thread_id, None);
    let edited = json!({"type": "message", "subtype": "message_changed", "channel": "D1", "ts": "1.3"});
    assert!(slack::parse_event(&edited, &slack_bot()).is_none());
    let from_bot = json!({"type": "message", "channel": "C1", "bot_id": "B1", "user": "U3", "text": "x", "ts": "1.4"});
    assert!(slack::parse_event(&from_bot, &slack_bot()).is_none());
    let mine = json!({"type": "message", "channel": "C1", "user": "UBOT", "text": "x", "ts": "1.5"});
    assert!(slack::parse_event(&mine, &slack_bot()).is_none());
    let auth = slack::api_result(StatusCode::OK, json!({"ok": false, "error": "invalid_auth"}), true).unwrap_err();
    assert!(auth.is_fatal() && auth.message.contains("app-level"));
    let scope =
        slack::api_result(StatusCode::OK, json!({"ok": false, "error": "missing_scope", "needed": "chat:write"}), false).unwrap_err();
    assert_eq!(scope.kind, ChannelErrorKind::Setup);
    assert!(scope.message.contains("chat:write"));
    assert_eq!(
        slack::send_body(&ReplyTarget { chat_id: "C1".into(), thread: Some("1.0".into()), reply_to: None }, "x")["thread_ts"],
        json!("1.0")
    );
}

// ---- rate limits ----

#[test]
fn retry_after_reads_header_then_body() {
    let mut headers = reqwest::header::HeaderMap::new();
    assert_eq!(http::retry_after(&headers, Some(&json!({"retry_after": 2.5}))), Duration::from_millis(2500));
    assert_eq!(http::retry_after(&headers, Some(&json!({"parameters": {"retry_after": 3}}))), Duration::from_secs(3));
    headers.insert(reqwest::header::RETRY_AFTER, "7".parse().unwrap());
    assert_eq!(http::retry_after(&headers, Some(&json!({"retry_after": 2}))), Duration::from_secs(7));
    assert_eq!(http::retry_after(&reqwest::header::HeaderMap::new(), None), Duration::from_secs(1));
}

// ---- reply splitting ----

#[test]
fn short_replies_stay_whole_and_long_ones_split_at_lines() {
    assert_eq!(split_reply("  hi  ", 2000), vec!["hi".to_owned()]);
    assert!(split_reply("   ", 2000).is_empty());
    let text = (1..=60).map(|n| format!("line number {n}")).collect::<Vec<_>>().join("\n");
    let pieces = split_reply(&text, 100);
    assert!(pieces.len() > 5);
    for piece in &pieces {
        assert!(piece.encode_utf16().count() <= 100, "{piece}");
        assert!(!piece.starts_with('\n'));
    }
    assert_eq!(pieces.join("\n"), text);
}

#[test]
fn split_keeps_code_fences_balanced_and_cuts_long_lines() {
    let code = (0..40).map(|n| format!("let value_{n} = {n};")).collect::<Vec<_>>().join("\n");
    let text = format!("Here:\n```rust\n{code}\n```\nDone.");
    let pieces = split_reply(&text, 200);
    assert!(pieces.len() > 2);
    for piece in &pieces {
        assert!(piece.encode_utf16().count() <= 200, "{piece}");
        assert_eq!(piece.matches("```").count() % 2, 0, "unbalanced: {piece}");
    }
    let long = "word ".repeat(1000);
    let pieces = split_reply(&long, 2000);
    assert!(pieces.iter().all(|piece| piece.encode_utf16().count() <= 2000));
    assert_eq!(pieces.join(" ").split_whitespace().count(), 1000);
    // Emoji count as two UTF-16 units each on Telegram.
    let emoji = "😀".repeat(3000);
    let pieces = split_reply(&emoji, telegram::TEXT_LIMIT);
    assert!(pieces.iter().all(|piece| piece.encode_utf16().count() <= telegram::TEXT_LIMIT));
    assert_eq!(pieces.concat(), emoji);
}

// ---- routing, guests, lanes ----

#[test]
fn owner_only_admits_the_owner_anywhere_and_no_one_else() {
    let row = row(PalChannelProvider::Telegram);
    assert_eq!(admit(&row, &message(ChatKind::Direct, "111", "111")), Some(Speaker::Owner));
    assert_eq!(admit(&row, &message(ChatKind::Direct, "222", "222")), None);
    // With no chats listed the owner may use the Pal in any chat; guests never.
    assert_eq!(admit(&row, &message(ChatKind::Group, "111", "-1")), Some(Speaker::Owner));
    assert_eq!(admit(&row, &message(ChatKind::Group, "222", "-1")), None);
}

#[test]
fn listed_and_anyone_admit_guests_only_where_allowed() {
    let mut row = row(PalChannelProvider::Telegram);
    row.audience = PalChannelAudience::Listed;
    row.allowed_user_ids = vec!["222".into()];
    row.allowed_chat_ids = vec!["-1".into()];
    assert_eq!(admit(&row, &message(ChatKind::Direct, "222", "222")), Some(Speaker::Guest));
    assert_eq!(admit(&row, &message(ChatKind::Direct, "333", "333")), None);
    assert_eq!(admit(&row, &message(ChatKind::Group, "222", "-1")), Some(Speaker::Guest));
    assert_eq!(admit(&row, &message(ChatKind::Group, "333", "-1")), None);
    assert_eq!(admit(&row, &message(ChatKind::Group, "222", "-2")), None, "chat not allowed");
    assert_eq!(admit(&row, &message(ChatKind::Group, "111", "-2")), None, "with chats listed, the owner too stays in them");
    row.audience = PalChannelAudience::Anyone;
    assert_eq!(admit(&row, &message(ChatKind::Group, "333", "-1")), Some(Speaker::Guest));
    assert_eq!(admit(&row, &message(ChatKind::Direct, "333", "333")), None, "strangers' direct messages stay out");
}

#[test]
fn group_replies_need_a_mention_unless_ambient() {
    let mut row = row(PalChannelProvider::Telegram);
    let mut group = message(ChatKind::Group, "111", "-1");
    assert_eq!(reply_decision(&row, &message(ChatKind::Direct, "111", "111")), ReplyDecision::Reply);
    assert_eq!(reply_decision(&row, &group), ReplyDecision::Skip);
    row.group_replies = PalChannelGroupReplies::Ambient;
    assert_eq!(reply_decision(&row, &group), ReplyDecision::Judge);
    group.addressed = true;
    assert_eq!(reply_decision(&row, &group), ReplyDecision::Reply);
}

#[test]
fn lanes_are_hashed_and_owner_dms_stand_apart() {
    let id = uuid::Uuid::now_v7();
    let owner_dm = message(ChatKind::Direct, "111", "111");
    let route = lane_route(id, &owner_dm, Speaker::Owner);
    assert_eq!(route, format!("im:telegram:{id}:owner:111"));
    let hash = lane_key_hash(&route);
    assert_eq!(hash.len(), 64);
    assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
    assert!(!hash.contains("111"));
    assert_eq!(hash, lane_key_hash(&route), "stable");
    assert_ne!(hash, lane_key_hash(&lane_route(id, &owner_dm, Speaker::Guest)), "a guest never shares the owner's lane");
    let mut group = message(ChatKind::Group, "222", "-1");
    assert_eq!(lane_route(id, &group, Speaker::Guest), lane_route(id, &group, Speaker::Owner), "one lane per group");
    group.thread_id = Some("5".into());
    assert_eq!(lane_route(id, &group, Speaker::Guest), format!("im:telegram:{id}:g:-1:t:5"));
    assert!(!lane_shared(&owner_dm, Speaker::Owner));
    assert!(lane_shared(&group, Speaker::Owner));
    assert!(lane_shared(&message(ChatKind::Direct, "222", "222"), Speaker::Guest));
    assert_ne!(delivery_hash(id, "111:7"), delivery_hash(uuid::Uuid::now_v7(), "111:7"));
}

#[test]
fn guest_memory_is_closed_unless_allowed_and_never_reaches_about_you() {
    assert_eq!(memory_access(Speaker::Owner, false), (false, true));
    assert_eq!(memory_access(Speaker::Guest, false), (true, false));
    assert_eq!(memory_access(Speaker::Guest, true), (false, false));
}

#[test]
fn guest_streaks_pause_until_the_owner_speaks() {
    let mut streaks = GuestStreaks::default();
    assert_eq!(streaks.guest("lane", 2), StreakVerdict::Reply);
    assert_eq!(streaks.guest("lane", 2), StreakVerdict::Reply);
    assert_eq!(streaks.guest("lane", 2), StreakVerdict::PauseNow);
    assert_eq!(streaks.guest("lane", 2), StreakVerdict::Paused);
    assert_eq!(streaks.guest("other", 2), StreakVerdict::Reply);
    streaks.owner("lane");
    assert_eq!(streaks.guest("lane", 2), StreakVerdict::Reply);
}

#[test]
fn turn_text_names_the_speaker_and_quotes_the_chat() {
    let mut group = message(ChatKind::Group, "222", "-1");
    group.quoted = Some(Quoted { author: "Ef".into(), text: "dinner at 7?".into() });
    let context = vec![ContextLine { speaker: "Ef".into(), text: "dinner at 7?".into() }];
    let text = turn_text(&group, Speaker::Guest, &context, &["They also sent a file, a.pdf, which is not passed on here.".into()]);
    assert!(text.starts_with("[Telegram, the chat \"Family\", from Sam (a guest, not your owner)]\n"));
    assert!(text.contains("<recent_chat>\nEf: dinner at 7?\n</recent_chat>"));
    assert!(text.contains("(replying to Ef: dinner at 7?)"));
    assert!(text.contains("a.pdf"));
    assert!(text.ends_with("hello"));
    let owner = turn_text(&message(ChatKind::Direct, "111", "111"), Speaker::Owner, &[], &[]);
    assert_eq!(owner, "[Telegram, a direct message, from Sam (your owner)]\nhello");
    assert!(channel_instructions(PalChannelProvider::Slack, true).contains("Only messages marked as from your owner"));
    assert!(!channel_instructions(PalChannelProvider::Slack, false).contains("guests"));
}

#[test]
fn judge_prompt_and_verdicts() {
    let prompt = judge::prompt(&judge::JudgeInput {
        pal_name: "Mira",
        pal_description: "Plans trips",
        group_context: "Ef: where should we go?",
        speaker: "Sam",
        text: "any ideas for Bali?",
        reply_to: None,
    });
    assert!(prompt.starts_with(judge::SYSTEM_PROMPT));
    assert!(prompt.contains("<assistant name=\"Mira\">\nPlans trips\n</assistant>"));
    assert!(prompt.contains("<recent_group_messages>\nEf: where should we go?\n</recent_group_messages>"));
    assert!(prompt.contains("<new_message>\nSam\nany ideas for Bali?\n</new_message>"));
    assert_eq!(judge::parse("REPLY"), Some(judge::Verdict::Reply));
    assert_eq!(judge::parse(" skip. "), Some(judge::Verdict::Skip));
    assert_eq!(judge::parse("I think the assistant should probably reply here"), None);
    assert_eq!(judge::parse("REPLYING"), None);
    assert_eq!(judge::parse(""), None);
    assert_eq!(judge::parse("REPLY or SKIP"), None, "both words decide nothing, and unknown stays silent");
    assert_eq!(judge::parse("SKIP, not REPLY"), None, "the first word must not win over the second");
    assert_eq!(judge::parse("REPLY REPLY"), Some(judge::Verdict::Reply), "one word repeated still decides");
}

// ---- secrets ----

#[test]
fn token_shapes_are_checked_and_only_states_come_back() {
    let id = uuid::Uuid::now_v7();
    assert!(secrets::check(PalChannelProvider::Slack, secrets::TokenKind::Bot, &format!("xapp-{}", "1a".repeat(12))).is_err());
    assert!(secrets::check(PalChannelProvider::Slack, secrets::TokenKind::App, &format!("xapp-{}", "1a".repeat(12))).is_ok());
    assert!(secrets::check(PalChannelProvider::Telegram, secrets::TokenKind::Bot, "not a token").is_err());
    let discord = format!("{}.{}.{}", "MTA".repeat(8), "Ab".repeat(3), "cd".repeat(15));
    assert!(secrets::check(PalChannelProvider::Discord, secrets::TokenKind::Bot, &discord).is_ok());
    assert_eq!(secrets::states(id, PalChannelProvider::Slack).app_token, Some(PalChannelSecretState::Missing));
    secrets::store(id, PalChannelProvider::Slack, secrets::TokenKind::Bot, &format!("xoxb-{}", "1a".repeat(12))).unwrap();
    assert!(!secrets::complete(id, PalChannelProvider::Slack), "Slack needs both");
    secrets::store(id, PalChannelProvider::Slack, secrets::TokenKind::App, &format!("xapp-{}", "1a".repeat(12))).unwrap();
    assert!(secrets::complete(id, PalChannelProvider::Slack));
    let tokens = secrets::load(id, PalChannelProvider::Slack).unwrap();
    assert!(tokens.bot.starts_with("xoxb-"));
    assert_eq!(format!("{tokens:?}"), "Tokens(<redacted>)");
    secrets::store(id, PalChannelProvider::Slack, secrets::TokenKind::Bot, "").unwrap();
    assert_eq!(secrets::states(id, PalChannelProvider::Slack).bot_token, PalChannelSecretState::Missing);
    secrets::remove_orphans(&[]);
    assert_eq!(secrets::states(id, PalChannelProvider::Slack).app_token, Some(PalChannelSecretState::Missing));
}

// ---- the service: connections, idempotency, guest gating in prompts and memory ----

struct Setup {
    _dir: crate::network::testutil::TempDir,
    service: PalService,
}

fn setup() -> Setup {
    let dir = crate::network::testutil::TempDir::new("pal-channels");
    let store = koko_store::Store::open_in_memory().unwrap();
    let service = PalService::for_tests(store, dir.path());
    Setup { _dir: dir, service }
}

#[test]
fn connections_need_an_owner_and_tokens_before_they_turn_on() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let mut notices = s.service.channels().subscribe();
    let created = s
        .service
        .channel_create(PalChannelsCreateParams {
            pal_id: pal.id,
            provider: PalChannelProvider::Telegram,
            label: None,
            owner_user_ids: vec![],
        })
        .unwrap();
    assert_eq!(created.label, "Mira on Telegram");
    assert!(!created.enabled);
    assert_eq!(created.status, PalChannelStatus::Stopped);
    assert_eq!(created.secrets.bot_token, PalChannelSecretState::Missing);
    assert_eq!(notices.try_recv().unwrap().channel_id, Some(created.id));
    let update = |enabled: Option<bool>, owner: Option<Vec<String>>| PalChannelsUpdateParams {
        channel_id: created.id,
        label: None,
        enabled,
        owner_user_ids: owner,
        audience: None,
        allowed_user_ids: None,
        allowed_chat_ids: None,
        group_replies: None,
        guest_access: None,
        guest_memory: None,
        guest_reply_limit: None,
    };
    assert!(matches!(s.service.channel_update(update(Some(true), None)), Err(PalError::Invalid(message)) if message.contains("user id")));
    s.service.channel_update(update(None, Some(vec![" 111 ".into(), "111".into()]))).unwrap();
    assert!(matches!(s.service.channel_update(update(Some(true), None)), Err(PalError::Invalid(message)) if message.contains("tokens")));
    let with_token = s.service.channel_set_secrets(created.id, Some(&telegram_token()), None).unwrap();
    assert_eq!(with_token.secrets.bot_token, PalChannelSecretState::Set);
    assert!(s.service.channel_set_secrets(created.id, None, Some("xapp-x")).is_err(), "Telegram has no app token");
    let on = s.service.channel_update(update(Some(true), None)).unwrap();
    assert!(on.enabled);
    assert_eq!(on.owner_user_ids, vec!["111".to_owned()]);
    // The wire form never carries a token.
    let wire = serde_json::to_string(&on).unwrap();
    assert!(!wire.contains(&telegram_token()));
    assert!(s.service.channel_update(PalChannelsUpdateParams { guest_reply_limit: Some(0), ..update(None, None) }).is_err());
    assert!(
        s.service
            .channel_update(PalChannelsUpdateParams { allowed_chat_ids: Some(vec!["has space".into()]), ..update(None, None) })
            .is_err()
    );
    assert_eq!(s.service.channel_list(Some(pal.id)).unwrap().len(), 1);
    assert!(s.service.channel_list(Some(uuid::Uuid::now_v7())).unwrap().is_empty());
    s.service.channel_delete(created.id).unwrap();
    assert!(s.service.channel_list(None).unwrap().is_empty());
    assert_eq!(secrets::states(created.id, PalChannelProvider::Telegram).bot_token, PalChannelSecretState::Missing);
}

#[test]
fn each_platform_message_is_delivered_once() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let channel = s
        .service
        .channel_create(PalChannelsCreateParams {
            pal_id: pal.id,
            provider: PalChannelProvider::Discord,
            label: None,
            owner_user_ids: vec![],
        })
        .unwrap();
    assert!(s.service.channel_first_delivery(channel.id, "5001").unwrap());
    assert!(!s.service.channel_first_delivery(channel.id, "5001").unwrap(), "a redelivery is skipped");
    assert!(s.service.channel_first_delivery(channel.id, "5002").unwrap());
}

#[test]
fn guest_turns_get_no_about_you_and_a_closed_memory_tool() {
    let s = setup();
    let pal = s.service.create(PalsCreateParams { name: "Mira".into(), ..Default::default() }).unwrap();
    let channel = s
        .service
        .channel_create(PalChannelsCreateParams {
            pal_id: pal.id,
            provider: PalChannelProvider::Slack,
            label: None,
            owner_user_ids: vec!["U1".into()],
        })
        .unwrap();
    let owner_lane = uuid::Uuid::now_v7();
    let shared_lane = uuid::Uuid::now_v7();
    for (thread_id, shared, key) in [(owner_lane, false, "owner"), (shared_lane, true, "group")] {
        s.service.link(pal.id, thread_id, LinkRole::Channel).unwrap();
        s.service
            .channel_set_lane(&LaneRow {
                lane_key_hash: lane_key_hash(key),
                channel_id: channel.id,
                pal_id: pal.id,
                thread_id,
                shared,
                kind: key.into(),
                created_at: Utc::now(),
            })
            .unwrap();
    }
    s.service
        .memory()
        .execute_tool(
            &MemoryToolContext::owner(pal.id, owner_lane),
            json!({"action": "write", "type": "user", "name": "coffee", "title": "Drinks oat flat whites", "description": "Coffee order", "body": "Oat flat white."}),
        )
        .unwrap();
    let owner_prompt = s.service.session_prompt(owner_lane, true).unwrap().text;
    let shared_prompt = s.service.session_prompt(shared_lane, true).unwrap().text;
    assert!(owner_prompt.contains("Drinks oat flat whites"));
    assert!(!shared_prompt.contains("Drinks oat flat whites"), "a shared chat withholds About you");
    assert!(shared_prompt.contains("## Talking on Slack"));
    assert!(shared_prompt.contains("Only messages marked as from your owner"));

    // A guest turn: every memory call is refused.
    let (guest, user_scope) = memory_access(Speaker::Guest, false);
    s.service.channels().begin_turn(shared_lane, TurnAccess { guest, user_scope });
    let refused = s.service.memory_tool(shared_lane, json!({"action": "list"}));
    assert!(matches!(refused, Err(PalError::Invalid(ref message)) if message.contains("owner")), "{refused:?}");
    s.service.channels().end_turn(shared_lane);

    // Guest memory allowed: the Pal's own scope only.
    let (guest, user_scope) = memory_access(Speaker::Guest, true);
    s.service.channels().begin_turn(shared_lane, TurnAccess { guest, user_scope });
    assert!(s.service.memory_tool(shared_lane, json!({"action": "list"})).is_ok());
    let about_you = s.service.memory_tool(shared_lane, json!({"action": "read", "scope": "user", "name": "user_coffee"}));
    assert!(about_you.is_err(), "{about_you:?}");
    s.service.channels().end_turn(shared_lane);

    // The owner typing in Koko itself is the owner.
    assert!(s.service.memory_tool(shared_lane, json!({"action": "read", "scope": "user", "name": "user_coffee"})).is_ok());

    // A lane whose connection was deleted stays shared.
    s.service.channel_delete(channel.id).unwrap();
    assert!(!s.service.session_prompt(owner_lane, true).unwrap().text.contains("Drinks oat flat whites"));
}

// ---- the supervisor, with a fake platform ----

type RunScript = (Vec<TransportEvent>, ChannelResult<()>);

#[derive(Default)]
struct FakeTransport {
    identify: Mutex<VecDeque<ChannelResult<BotIdentity>>>,
    runs: Mutex<VecDeque<RunScript>>,
    sent: Mutex<Vec<(ReplyTarget, String)>>,
}

#[async_trait]
impl Transport for FakeTransport {
    async fn identify(&self) -> ChannelResult<BotIdentity> {
        self.identify.lock().unwrap().pop_front().unwrap_or_else(|| Ok(bot()))
    }

    async fn run(&self, _bot: &BotIdentity, events: &mpsc::Sender<TransportEvent>, cancel: &CancellationToken) -> ChannelResult<()> {
        let script = self.runs.lock().unwrap().pop_front();
        match script {
            Some((script_events, outcome)) => {
                for event in script_events {
                    events.send(event).await.unwrap();
                }
                tokio::task::yield_now().await;
                outcome
            }
            None => {
                cancel.cancelled().await;
                Ok(())
            }
        }
    }

    async fn send(&self, target: &ReplyTarget, text: &str) -> ChannelResult<()> {
        self.sent.lock().unwrap().push((target.clone(), text.to_owned()));
        Ok(())
    }

    async fn typing(&self, _target: &ReplyTarget) -> ChannelResult<()> {
        Ok(())
    }

    async fn download(&self, _attachment: &Attachment, _max_bytes: usize) -> ChannelResult<Vec<u8>> {
        Err(ChannelError::transient("no files here"))
    }

    fn text_limit(&self) -> usize {
        100
    }

    fn typing_every(&self) -> Option<Duration> {
        None
    }
}

#[derive(Default)]
struct FakeHost {
    statuses: Mutex<Vec<(PalChannelStatus, Option<String>)>>,
    messages: Mutex<Vec<String>>,
}

#[async_trait]
impl Host for FakeHost {
    fn status(&self, status: PalChannelStatus, reason: Option<String>, _bot_name: Option<String>) {
        self.statuses.lock().unwrap().push((status, reason));
    }

    async fn message(self: Arc<Self>, _transport: Arc<dyn Transport>, message: InboundMessage) {
        self.messages.lock().unwrap().push(message.message_key);
    }
}

fn statuses(host: &FakeHost) -> Vec<PalChannelStatus> {
    host.statuses.lock().unwrap().iter().map(|(status, _)| *status).collect()
}

#[test]
fn backoff_doubles_to_a_minute_and_resets() {
    let mut backoff = Backoff::default();
    let waits: Vec<u64> = (0..9).map(|_| backoff.next().as_secs()).collect();
    assert_eq!(waits, vec![1, 2, 4, 8, 16, 32, 60, 60, 60]);
    backoff.reset();
    assert_eq!(backoff.next().as_secs(), 1);
}

#[tokio::test(start_paused = true)]
async fn supervisor_retries_drops_and_stops_cleanly() {
    let transport = Arc::new(FakeTransport::default());
    transport.identify.lock().unwrap().push_back(Err(ChannelError::transient("Could not reach Telegram.")));
    transport.runs.lock().unwrap().push_back((
        vec![TransportEvent::Connected, TransportEvent::Message(Box::new(message(ChatKind::Direct, "111", "111")))],
        Err(ChannelError::transient("The connection dropped.")),
    ));
    let host = Arc::new(FakeHost::default());
    let cancel = CancellationToken::new();
    let task = tokio::spawn(supervisor::run(transport.clone(), host.clone(), cancel.clone()));
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert_eq!(statuses(&host).last(), Some(&PalChannelStatus::Connecting), "waiting on its second connection");
    cancel.cancel();
    task.await.unwrap();
    assert_eq!(
        statuses(&host),
        vec![
            PalChannelStatus::Connecting,
            PalChannelStatus::Error,
            PalChannelStatus::Connecting,
            PalChannelStatus::Connected,
            PalChannelStatus::Error,
            PalChannelStatus::Connecting,
            PalChannelStatus::Stopped,
        ]
    );
    assert_eq!(host.statuses.lock().unwrap()[1].1.as_deref(), Some("Could not reach Telegram."));
    assert_eq!(*host.messages.lock().unwrap(), vec!["111:1".to_owned()]);
}

#[tokio::test(start_paused = true)]
async fn supervisor_halts_on_a_refused_token_until_restarted() {
    let transport = Arc::new(FakeTransport::default());
    transport.identify.lock().unwrap().push_back(Err(ChannelError::auth("Telegram refused the bot token.")));
    let host = Arc::new(FakeHost::default());
    supervisor::run(transport, host.clone(), CancellationToken::new()).await;
    assert_eq!(statuses(&host), vec![PalChannelStatus::Connecting, PalChannelStatus::Error]);

    let transport = Arc::new(FakeTransport::default());
    transport.runs.lock().unwrap().push_back((vec![TransportEvent::Connected], Err(ChannelError::setup("Turn on Message Content."))));
    let host = Arc::new(FakeHost::default());
    supervisor::run(transport, host.clone(), CancellationToken::new()).await;
    assert_eq!(statuses(&host), vec![PalChannelStatus::Connecting, PalChannelStatus::Connected, PalChannelStatus::Error]);
    assert_eq!(host.statuses.lock().unwrap()[2].1.as_deref(), Some("Turn on Message Content."));
}

#[tokio::test(start_paused = true)]
async fn supervisor_reconnects_soon_after_a_refresh() {
    let transport = Arc::new(FakeTransport::default());
    transport.runs.lock().unwrap().push_back((vec![TransportEvent::Connected], Ok(())));
    let host = Arc::new(FakeHost::default());
    let cancel = CancellationToken::new();
    let task = tokio::spawn(supervisor::run(transport.clone(), host.clone(), cancel.clone()));
    tokio::time::sleep(Duration::from_millis(1500)).await;
    // Connected, dropped on request, and connecting again after one second.
    assert_eq!(statuses(&host), vec![PalChannelStatus::Connecting, PalChannelStatus::Connected, PalChannelStatus::Connecting]);
    cancel.cancel();
    task.await.unwrap();
    assert_eq!(statuses(&host).last(), Some(&PalChannelStatus::Stopped));
}
