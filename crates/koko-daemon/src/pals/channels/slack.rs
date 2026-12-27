//! Slack through Socket Mode, built in the shape of the Telegram and Discord connections
//! (no upstream Slack adapter). `apps.connections.open` with the app-level `xapp-` token gives a
//! WebSocket URL; every envelope is acknowledged at once; replies go out with
//! `chat.postMessage` and the bot's `xoxb-` token. Nothing listens for Slack: no Request
//! URL is needed.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use futures::{SinkExt as _, StreamExt as _};
use koko_protocol::PalChannelProvider;
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use super::http::{self, send_json};
use super::{Attachment, BotIdentity, ChannelError, ChannelResult, ChatKind, InboundMessage, ReplyTarget, Transport, TransportEvent};

const APP: &str = "Slack";
const API: &str = "https://slack.com/api";
/// Slack takes up to 40,000 characters; stay a little under.
pub(crate) const TEXT_LIMIT: usize = 39_000;

enum Body<'a> {
    Empty,
    Json(&'a Value),
    Query(&'a [(&'a str, &'a str)]),
}

pub(crate) struct Slack {
    client: reqwest::Client,
    bot_token: Zeroizing<String>,
    app_token: Zeroizing<String>,
    names: Mutex<HashMap<String, String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What a Web API answer means, in plain words. `app_token` says which token was used.
pub(crate) fn api_result(status: StatusCode, body: Value, app_token: bool) -> ChannelResult<Value> {
    if body.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(body);
    }
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match code {
        "invalid_auth" | "not_authed" | "account_inactive" | "token_revoked" | "token_expired" => Err(ChannelError::auth(if app_token {
            "Slack refused the app-level token. Make a new one under Basic Information, App-Level Tokens, with connections:write."
        } else {
            "Slack refused the bot token. Copy the Bot User OAuth Token (xoxb-) from OAuth and Permissions again."
        })),
        "not_allowed_token_type" => Err(ChannelError::auth(if app_token {
            "That is not an app-level token. Make one under Basic Information, App-Level Tokens (it starts with xapp-)."
        } else {
            "That is not a bot token. Copy the Bot User OAuth Token (xoxb-) from OAuth and Permissions."
        })),
        "missing_scope" => {
            let needed = body.get("needed").and_then(Value::as_str).unwrap_or("a scope");
            Err(ChannelError::setup(format!(
                "The Slack app is missing the {needed} scope. Add it under OAuth and Permissions, then reinstall the app."
            )))
        }
        "not_in_channel" | "channel_not_found" => Err(ChannelError::transient("The bot is not in that channel. Invite it with /invite.")),
        "" => Err(ChannelError::transient(format!("Slack answered with an error ({status})."))),
        other => Err(ChannelError::transient(format!("Slack said: {}", super::clamp_chars(other, 120)))),
    }
}

/// What to do with one Socket Mode frame.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Frame {
    Hello,
    /// Slack will close this socket; open a new one.
    Refresh,
    /// Socket Mode was turned off for the app.
    Disabled,
    /// An envelope to acknowledge, with its event when it is one for the Pal.
    Envelope {
        envelope_id: String,
        event: Option<Value>,
    },
    Other,
}

pub(crate) fn parse_frame(text: &str) -> Frame {
    let Ok(frame) = serde_json::from_str::<Value>(text) else { return Frame::Other };
    match frame.get("type").and_then(Value::as_str) {
        Some("hello") => Frame::Hello,
        Some("disconnect") => match frame.get("reason").and_then(Value::as_str) {
            Some("link_disabled") => Frame::Disabled,
            _ => Frame::Refresh,
        },
        Some(kind) => match frame.get("envelope_id").and_then(Value::as_str) {
            Some(envelope_id) => Frame::Envelope {
                envelope_id: envelope_id.to_owned(),
                event: (kind == "events_api").then(|| frame.pointer("/payload/event").cloned()).flatten(),
            },
            None => Frame::Other,
        },
        None => Frame::Other,
    }
}

/// The acknowledgement Slack waits for (within 3 seconds) for every envelope.
pub(crate) fn ack(envelope_id: &str) -> Value {
    json!({ "envelope_id": envelope_id })
}

/// Parse a `message` event. Names are filled in afterwards from `users.info`.
pub(crate) fn parse_event(event: &Value, bot: &BotIdentity) -> Option<InboundMessage> {
    if event.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    // Edits, joins, bot posts and the like have a subtype; a shared file keeps its message.
    match event.get("subtype").and_then(Value::as_str) {
        None | Some("file_share" | "thread_broadcast") => {}
        Some(_) => return None,
    }
    if event.get("bot_id").is_some_and(|bot_id| !bot_id.is_null()) {
        return None;
    }
    let sender_id = event.get("user").and_then(Value::as_str)?.to_owned();
    if sender_id == bot.user_id {
        return None;
    }
    let channel = event.get("channel").and_then(Value::as_str)?.to_owned();
    let ts = event.get("ts").and_then(Value::as_str)?.to_owned();
    let kind = match event.get("channel_type").and_then(Value::as_str) {
        Some("im") => ChatKind::Direct,
        Some(_) => ChatKind::Group,
        None if channel.starts_with('D') => ChatKind::Direct,
        None => ChatKind::Group,
    };
    let thread = event.get("thread_ts").and_then(Value::as_str).filter(|thread| !thread.is_empty()).map(str::to_owned);
    let raw = event.get("text").and_then(Value::as_str).unwrap_or("");
    let tag = format!("<@{}>", bot.user_id);
    let addressed = raw.contains(tag.as_str());
    let text = raw.replace(tag.as_str(), " ").split_whitespace().collect::<Vec<_>>().join(" ");
    let attachments: Vec<Attachment> = event
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|file| {
            Some(Attachment {
                name: file.get("name").and_then(Value::as_str).unwrap_or("file").to_owned(),
                media_type: file.get("mimetype").and_then(Value::as_str).unwrap_or("application/octet-stream").to_owned(),
                size: file.get("size").and_then(Value::as_u64),
                source: file.get("url_private").and_then(Value::as_str)?.to_owned(),
            })
        })
        .collect();
    if text.is_empty() && attachments.is_empty() {
        return None;
    }
    Some(InboundMessage {
        provider: PalChannelProvider::Slack,
        message_key: format!("{channel}:{ts}"),
        kind,
        chat_id: channel.clone(),
        thread_id: if kind == ChatKind::Group { thread.clone() } else { None },
        chat_name: None,
        sender_id: sender_id.clone(),
        sender_name: sender_id,
        text,
        addressed,
        quoted: None,
        attachments,
        reply: ReplyTarget { chat_id: channel, thread, reply_to: None },
    })
}

pub(crate) fn send_body(target: &ReplyTarget, text: &str) -> Value {
    let mut body = json!({ "channel": target.chat_id, "text": text, "unfurl_links": false, "unfurl_media": false });
    if let Some(thread) = &target.thread {
        body["thread_ts"] = json!(thread);
    }
    body
}

impl Slack {
    pub(crate) fn new(bot_token: Zeroizing<String>, app_token: Zeroizing<String>) -> ChannelResult<Self> {
        Ok(Self { client: http::client()?, bot_token, app_token, names: Mutex::default() })
    }

    /// A Web API call: JSON for writes, query parameters for reads, nothing for the rest.
    async fn call(&self, method: &str, body: Body<'_>, app_token: bool) -> ChannelResult<Value> {
        let url = format!("{API}/{method}");
        let token = if app_token { self.app_token.as_str() } else { self.bot_token.as_str() };
        let auth = format!("Bearer {token}");
        let (status, reply) = send_json(APP, || {
            let request = match &body {
                Body::Empty => self.client.post(&url),
                Body::Json(body) => self.client.post(&url).json(body),
                Body::Query(query) => self.client.get(&url).query(query),
            };
            request.header(reqwest::header::AUTHORIZATION, &auth)
        })
        .await?;
        api_result(status, reply, app_token)
    }

    /// A user's or channel's name, cached; the id when Slack will not say.
    async fn name_of(&self, kind: &str, id: &str) -> String {
        let key = format!("{kind}:{id}");
        if let Some(name) = locked(&self.names).get(&key) {
            return name.clone();
        }
        let (method, field, pointer) = match kind {
            "user" => ("users.info", "user", "/user"),
            _ => ("conversations.info", "channel", "/channel"),
        };
        let name = match self.call(method, Body::Query(&[(field, id)]), false).await {
            Ok(reply) => reply.pointer(pointer).and_then(|found| {
                found
                    .pointer("/profile/display_name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .or_else(|| found.pointer("/profile/real_name").and_then(Value::as_str).filter(|name| !name.is_empty()))
                    .or_else(|| found.get("name").and_then(Value::as_str))
                    .map(str::to_owned)
            }),
            Err(_) => None,
        };
        match name {
            Some(name) => {
                let mut names = locked(&self.names);
                if names.len() > 2_000 {
                    names.clear();
                }
                names.insert(key, name.clone());
                name
            }
            None => id.to_owned(),
        }
    }
}

#[async_trait]
impl Transport for Slack {
    async fn identify(&self) -> ChannelResult<BotIdentity> {
        let me = self.call("auth.test", Body::Empty, false).await?;
        let user_id =
            me.get("user_id").and_then(Value::as_str).ok_or_else(|| ChannelError::transient("Slack did not say who the bot is."))?;
        let name = me.get("user").and_then(Value::as_str).unwrap_or("bot");
        Ok(BotIdentity { user_id: user_id.to_owned(), display_name: name.to_owned(), handle: None })
    }

    async fn check(&self) -> ChannelResult<BotIdentity> {
        let bot = self.identify().await?;
        self.call("apps.connections.open", Body::Empty, true).await?;
        Ok(bot)
    }

    async fn run(&self, bot: &BotIdentity, events: &mpsc::Sender<TransportEvent>, cancel: &CancellationToken) -> ChannelResult<()> {
        let opened = self.call("apps.connections.open", Body::Empty, true).await.map_err(|error| {
            if error.is_fatal() {
                error
            } else {
                ChannelError::setup(format!("{} Check that Socket Mode is on for the app.", error.message))
            }
        })?;
        let url =
            opened.get("url").and_then(Value::as_str).ok_or_else(|| ChannelError::transient("Slack did not hand over a connection."))?;
        let (mut socket, _) = tokio::select! {
            () = cancel.cancelled() => return Ok(()),
            connected = tokio_tungstenite::connect_async(url) => {
                connected.map_err(|_| ChannelError::transient("Could not reach Slack. Check the internet connection."))?
            }
        };
        loop {
            let frame = tokio::select! {
                () = cancel.cancelled() => {
                    let _ = socket.close(None).await;
                    return Ok(());
                }
                frame = socket.next() => frame,
            };
            let text = match frame {
                Some(Ok(Message::Text(text))) => text.to_string(),
                Some(Ok(Message::Ping(_))) => {
                    let _ = socket.flush().await;
                    continue;
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Ok(()),
                Some(Ok(_)) => continue,
            };
            match parse_frame(&text) {
                Frame::Hello => {
                    if events.send(TransportEvent::Connected).await.is_err() {
                        return Ok(());
                    }
                }
                Frame::Refresh => {
                    let _ = socket.close(None).await;
                    return Ok(());
                }
                Frame::Disabled => {
                    return Err(ChannelError::setup("Socket Mode was turned off for this Slack app. Turn it back on under Socket Mode."));
                }
                Frame::Envelope { envelope_id, event } => {
                    socket
                        .send(Message::Text(ack(&envelope_id).to_string().into()))
                        .await
                        .map_err(|_| ChannelError::transient("The Slack connection dropped."))?;
                    let Some(mut message) = event.as_ref().and_then(|event| parse_event(event, bot)) else { continue };
                    message.sender_name = self.name_of("user", &message.sender_id).await;
                    if message.kind == ChatKind::Group {
                        message.chat_name = Some(format!("#{}", self.name_of("channel", &message.chat_id).await));
                    }
                    if events.send(TransportEvent::Message(Box::new(message))).await.is_err() {
                        return Ok(());
                    }
                }
                Frame::Other => {}
            }
        }
    }

    async fn send(&self, target: &ReplyTarget, text: &str) -> ChannelResult<()> {
        self.call("chat.postMessage", Body::Json(&send_body(target, text)), false).await.map(|_| ())
    }

    async fn typing(&self, _target: &ReplyTarget) -> ChannelResult<()> {
        // Bots on Socket Mode have no typing indicator.
        Ok(())
    }

    async fn download(&self, attachment: &Attachment, max_bytes: usize) -> ChannelResult<Vec<u8>> {
        if attachment.size.is_some_and(|size| size as usize > max_bytes) {
            return Err(ChannelError::transient("The file is too large to pass on."));
        }
        let url = reqwest::Url::parse(&attachment.source).map_err(|_| ChannelError::transient("The file link is not valid."))?;
        let host = url.host_str().unwrap_or("");
        // The bot token goes only to Slack's own file host.
        if url.scheme() != "https" || !(host == "files.slack.com" || host.ends_with(".slack.com")) {
            return Err(ChannelError::transient("The file is not on Slack's own servers."));
        }
        let request = self.client.get(url).header(reqwest::header::AUTHORIZATION, format!("Bearer {}", self.bot_token.as_str()));
        http::download(APP, request, max_bytes).await
    }

    fn text_limit(&self) -> usize {
        TEXT_LIMIT
    }

    fn typing_every(&self) -> Option<Duration> {
        None
    }
}
