// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Telegram through the Bot API with long polling (`getUpdates`), ported from the upstream
//! Telegram adapter. Outbound only: the bot asks Telegram for new messages; Koko never
//! sets a webhook.

use std::time::Duration;

use async_trait::async_trait;
use koko_protocol::PalChannelProvider;
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use super::http::{self, send_json, send_json_within};
use super::{
    Attachment, BotIdentity, ChannelError, ChannelResult, ChatKind, InboundMessage, Quoted, ReplyTarget, Transport, TransportEvent,
};

const APP: &str = "Telegram";
const API: &str = "https://api.telegram.org";
/// Telegram's message limit, in UTF-16 code units.
pub(crate) const TEXT_LIMIT: usize = 4096;
/// How long one `getUpdates` call waits for news.
const POLL_SECONDS: u64 = 50;
/// Messages older than this when they arrive (sent while Koko was off) are not answered.
const STALE_AFTER_SECONDS: i64 = 30 * 60;

pub(crate) struct Telegram {
    client: reqwest::Client,
    token: Zeroizing<String>,
}

impl Telegram {
    pub(crate) fn new(token: Zeroizing<String>) -> ChannelResult<Self> {
        Ok(Self { client: http::client()?, token })
    }

    fn method_url(&self, method: &str) -> String {
        format!("{API}/bot{}/{method}", self.token.as_str())
    }

    async fn call(&self, method: &str, body: &Value) -> ChannelResult<Value> {
        let url = self.method_url(method);
        let (status, reply) = send_json(APP, || self.client.post(&url).json(body)).await?;
        result(status, reply)
    }
}

/// The `result` of a Bot API answer, or what went wrong in plain words.
pub(crate) fn result(status: StatusCode, reply: Value) -> ChannelResult<Value> {
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(reply.get("result").cloned().unwrap_or(Value::Null));
    }
    let description = reply.get("description").and_then(Value::as_str).unwrap_or("").to_owned();
    let lower = description.to_lowercase();
    match status.as_u16() {
        401 | 404 => Err(ChannelError::auth("Telegram refused the bot token. Paste the token BotFather gave you again.")),
        409 if lower.contains("webhook") => Err(ChannelError::setup(
            "This bot has a webhook set, so Telegram will not hand its messages to Koko. Remove the webhook (deleteWebhook) and try again.",
        )),
        409 => Err(ChannelError::transient("Another program is reading this bot's messages. Stop it, or Koko keeps retrying.")),
        403 => Err(ChannelError::transient("Telegram would not let the bot post there. It may have been removed from the chat.")),
        _ if description.is_empty() => Err(ChannelError::transient(format!("Telegram answered with an error ({status})."))),
        _ => Err(ChannelError::transient(format!("Telegram said: {}", super::clamp_chars(&description, 200)))),
    }
}

fn utf16_slice(text: &str, offset: usize, length: usize) -> Option<(usize, usize)> {
    let mut start = None;
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        if units == offset {
            start = Some(index);
        }
        if units == offset + length {
            return start.map(|start| (start, index));
        }
        units += ch.len_utf16();
    }
    if units == offset + length { start.map(|start| (start, text.len())) } else { None }
}

fn display_name(user: &Value) -> String {
    let first = user.get("first_name").and_then(Value::as_str).unwrap_or("");
    let last = user.get("last_name").and_then(Value::as_str).unwrap_or("");
    let full = format!("{first} {last}").trim().to_owned();
    if !full.is_empty() {
        return full;
    }
    user.get("username").and_then(Value::as_str).map(|name| format!("@{name}")).unwrap_or_else(|| "Someone".to_owned())
}

fn id_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

/// Parse one update into a message for the Pal. `None` for anything that is not a new
/// text or media message from a person (edits, channel posts, bots, stale messages).
pub(crate) fn parse_update(update: &Value, bot: &BotIdentity, now_unix: i64) -> Option<InboundMessage> {
    let message = update.get("message")?;
    let from = message.get("from")?;
    if from.get("is_bot").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    if message.get("date").and_then(Value::as_i64).is_some_and(|date| now_unix - date > STALE_AFTER_SECONDS) {
        return None;
    }
    let chat = message.get("chat")?;
    let kind = match chat.get("type").and_then(Value::as_str)? {
        "private" => ChatKind::Direct,
        "group" | "supergroup" => ChatKind::Group,
        _ => return None,
    };
    let chat_id = id_text(chat.get("id"))?;
    let message_id = id_text(message.get("message_id"))?;
    let sender_id = id_text(from.get("id"))?;
    let thread_id = if message.get("is_topic_message").and_then(Value::as_bool) == Some(true) {
        id_text(message.get("message_thread_id"))
    } else {
        None
    };
    let (raw_text, entities) = match message.get("text").and_then(Value::as_str) {
        Some(text) => (text, message.get("entities")),
        None => (message.get("caption").and_then(Value::as_str).unwrap_or(""), message.get("caption_entities")),
    };
    // Mentions of the bot, by @handle, by a tap on its name, or as a command target.
    let mut addressed = false;
    let mut cuts: Vec<(usize, usize)> = Vec::new();
    for entity in entities.and_then(Value::as_array).into_iter().flatten() {
        let offset = entity.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let length = entity.get("length").and_then(Value::as_u64).unwrap_or(0) as usize;
        let Some((start, end)) = utf16_slice(raw_text, offset, length) else { continue };
        let piece = &raw_text[start..end];
        let mine = match entity.get("type").and_then(Value::as_str) {
            Some("mention") => bot.handle.as_deref().is_some_and(|handle| piece.trim_start_matches('@').eq_ignore_ascii_case(handle)),
            Some("text_mention") => entity.pointer("/user/id").and_then(|id| id_text(Some(id))).is_some_and(|id| id == bot.user_id),
            Some("bot_command") => bot
                .handle
                .as_deref()
                .is_some_and(|handle| piece.split_once('@').is_some_and(|(_, target)| target.eq_ignore_ascii_case(handle))),
            _ => false,
        };
        if mine {
            addressed = true;
            if entity.get("type").and_then(Value::as_str) != Some("bot_command") {
                cuts.push((start, end));
            }
        }
    }
    let mut text = raw_text.to_owned();
    for (start, end) in cuts.into_iter().rev() {
        text.replace_range(start..end, "");
    }
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let reply_to = message.get("reply_to_message");
    // A topic's first message is not a real reply.
    let real_reply = reply_to.filter(|reply| thread_id.is_none() || id_text(reply.get("message_id")) != thread_id);
    if let Some(reply) = real_reply
        && reply.pointer("/from/id").and_then(|id| id_text(Some(id))).is_some_and(|id| id == bot.user_id)
    {
        addressed = true;
    }
    let quoted = real_reply.and_then(|reply| {
        let text = reply.get("text").or_else(|| reply.get("caption")).and_then(Value::as_str)?;
        Some(Quoted { author: reply.get("from").map(display_name).unwrap_or_else(|| "Someone".to_owned()), text: text.to_owned() })
    });
    let mut attachments = Vec::new();
    if let Some(photo) = message.get("photo").and_then(Value::as_array).and_then(|sizes| sizes.last())
        && let Some(file_id) = photo.get("file_id").and_then(Value::as_str)
    {
        attachments.push(Attachment {
            name: "photo.jpg".to_owned(),
            media_type: "image/jpeg".to_owned(),
            size: photo.get("file_size").and_then(Value::as_u64),
            source: file_id.to_owned(),
        });
    }
    if let Some(document) = message.get("document")
        && let Some(file_id) = document.get("file_id").and_then(Value::as_str)
    {
        attachments.push(Attachment {
            name: document.get("file_name").and_then(Value::as_str).unwrap_or("file").to_owned(),
            media_type: document.get("mime_type").and_then(Value::as_str).unwrap_or("application/octet-stream").to_owned(),
            size: document.get("file_size").and_then(Value::as_u64),
            source: file_id.to_owned(),
        });
    }
    if text.is_empty() && attachments.is_empty() {
        return None;
    }
    let chat_name = match kind {
        ChatKind::Group => chat.get("title").and_then(Value::as_str).map(str::to_owned),
        ChatKind::Direct => None,
    };
    Some(InboundMessage {
        provider: PalChannelProvider::Telegram,
        message_key: format!("{chat_id}:{message_id}"),
        kind,
        chat_id: chat_id.clone(),
        thread_id: thread_id.clone(),
        chat_name,
        sender_id,
        sender_name: display_name(from),
        text,
        addressed,
        quoted,
        attachments,
        reply: ReplyTarget { chat_id, thread: thread_id, reply_to: (kind == ChatKind::Group).then_some(message_id) },
    })
}

/// The body of a `sendMessage` call for one piece of a reply.
pub(crate) fn send_body(target: &ReplyTarget, text: &str) -> Value {
    let mut body = json!({ "chat_id": target.chat_id, "text": text, "link_preview_options": { "is_disabled": true } });
    if let Some(thread) = target.thread.as_deref().and_then(|thread| thread.parse::<i64>().ok()) {
        body["message_thread_id"] = json!(thread);
    }
    if let Some(reply_to) = target.reply_to.as_deref().and_then(|id| id.parse::<i64>().ok()) {
        body["reply_parameters"] = json!({ "message_id": reply_to, "allow_sending_without_reply": true });
    }
    body
}

/// Confirm polling works before announcing a connection, without waiting for a message on an idle bot.
/// An empty first response still starts long polling, even though it leaves the offset unset.
pub(super) fn poll_body(announced: bool, offset: Option<i64>) -> Value {
    let timeout = if announced { POLL_SECONDS } else { 0 };
    let mut body = json!({ "timeout": timeout, "allowed_updates": ["message"] });
    if let Some(offset) = offset {
        body["offset"] = json!(offset);
    }
    body
}

/// The next `offset` after a batch of updates: one past the highest `update_id`.
pub(crate) fn next_offset(current: Option<i64>, updates: &[Value]) -> Option<i64> {
    updates.iter().filter_map(|update| update.get("update_id").and_then(Value::as_i64)).map(|id| id + 1).chain(current).max()
}

#[async_trait]
impl Transport for Telegram {
    async fn identify(&self) -> ChannelResult<BotIdentity> {
        let me = self.call("getMe", &json!({})).await?;
        let user_id = id_text(me.get("id")).ok_or_else(|| ChannelError::transient("Telegram did not say who the bot is."))?;
        let handle = me.get("username").and_then(Value::as_str).map(str::to_lowercase);
        let display_name = handle.as_deref().map(|handle| format!("@{handle}")).unwrap_or_else(|| display_name(&me));
        Ok(BotIdentity { user_id, display_name, handle })
    }

    async fn run(&self, bot: &BotIdentity, events: &mpsc::Sender<TransportEvent>, cancel: &CancellationToken) -> ChannelResult<()> {
        let url = self.method_url("getUpdates");
        let mut offset: Option<i64> = None;
        let mut announced = false;
        loop {
            let body = poll_body(announced, offset);
            let poll = send_json_within(APP, Duration::from_secs(POLL_SECONDS + 15), || self.client.post(&url).json(&body));
            let answer = tokio::select! {
                () = cancel.cancelled() => return Ok(()),
                answer = poll => answer,
            };
            let (status, reply) = answer?;
            let updates = result(status, reply)?;
            let updates = updates.as_array().cloned().unwrap_or_default();
            if !announced {
                announced = true;
                if events.send(TransportEvent::Connected).await.is_err() {
                    return Ok(());
                }
            }
            offset = next_offset(offset, &updates);
            let now = chrono::Utc::now().timestamp();
            for update in &updates {
                if let Some(message) = parse_update(update, bot, now)
                    && events.send(TransportEvent::Message(Box::new(message))).await.is_err()
                {
                    return Ok(());
                }
            }
        }
    }

    async fn send(&self, target: &ReplyTarget, text: &str) -> ChannelResult<()> {
        match self.call("sendMessage", &send_body(target, text)).await {
            Ok(_) => Ok(()),
            // The quoted message or topic may be gone: send it plainly instead.
            Err(error) if target.reply_to.is_some() || target.thread.is_some() => {
                tracing::debug!(%error, "Telegram refused a reply; sending it without the quote");
                let plain = ReplyTarget { chat_id: target.chat_id.clone(), thread: None, reply_to: None };
                self.call("sendMessage", &send_body(&plain, text)).await.map(|_| ())
            }
            Err(error) => Err(error),
        }
    }

    async fn typing(&self, target: &ReplyTarget) -> ChannelResult<()> {
        let mut body = json!({ "chat_id": target.chat_id, "action": "typing" });
        if let Some(thread) = target.thread.as_deref().and_then(|thread| thread.parse::<i64>().ok()) {
            body["message_thread_id"] = json!(thread);
        }
        self.call("sendChatAction", &body).await.map(|_| ())
    }

    async fn download(&self, attachment: &Attachment, max_bytes: usize) -> ChannelResult<Vec<u8>> {
        let file = self.call("getFile", &json!({ "file_id": attachment.source })).await?;
        let path =
            file.get("file_path").and_then(Value::as_str).ok_or_else(|| ChannelError::transient("Telegram did not hand over the file."))?;
        if file.get("file_size").and_then(Value::as_u64).is_some_and(|size| size as usize > max_bytes) {
            return Err(ChannelError::transient("The file is too large to pass on."));
        }
        let url = format!("{API}/file/bot{}/{path}", self.token.as_str());
        http::download(APP, self.client.get(url), max_bytes).await
    }

    fn text_limit(&self) -> usize {
        TEXT_LIMIT
    }

    fn typing_every(&self) -> Option<Duration> {
        Some(Duration::from_secs(4))
    }
}
