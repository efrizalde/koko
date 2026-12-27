// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Discord through the Gateway (an outbound WebSocket) and the REST API, ported from
//! Upstream Discord adapter: identify with the message intents, heartbeat, resume after a
//! drop, read `MESSAGE_CREATE`, and post with the create-message endpoint.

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
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use super::http::{self, send_json};
use super::{
    Attachment, BotIdentity, ChannelError, ChannelResult, ChatKind, InboundMessage, Quoted, ReplyTarget, Transport, TransportEvent,
};

const APP: &str = "Discord";
const API: &str = "https://discord.com/api/v10";
/// Discord's message limit.
pub(crate) const TEXT_LIMIT: usize = 2000;

/// `GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT`.
pub(crate) const INTENTS: u64 = 1 | (1 << 9) | (1 << 12) | (1 << 15);

const OP_DISPATCH: u64 = 0;
const OP_HEARTBEAT: u64 = 1;
const OP_IDENTIFY: u64 = 2;
const OP_RESUME: u64 = 6;
const OP_RECONNECT: u64 = 7;
const OP_INVALID_SESSION: u64 = 9;
const OP_HELLO: u64 = 10;
const OP_HEARTBEAT_ACK: u64 = 11;

/// What a resume needs after a drop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResumeState {
    pub session_id: String,
    pub url: String,
    pub seq: Option<u64>,
}

pub(crate) struct Discord {
    client: reqwest::Client,
    token: Zeroizing<String>,
    resume: Mutex<Option<ResumeState>>,
    /// Channel names seen in `GUILD_CREATE`, for the turn's "where" line.
    channel_names: Mutex<HashMap<String, String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What a REST answer means, in plain words.
pub(crate) fn rest_result(status: StatusCode, body: Value) -> ChannelResult<Value> {
    if status.is_success() {
        return Ok(body);
    }
    match status.as_u16() {
        401 => Err(ChannelError::auth("Discord refused the bot token. Reset the token on the Bot page and paste the new one.")),
        403 => Err(ChannelError::transient("Discord would not let the bot do that there. Check its permissions in that channel.")),
        _ => {
            let message = body.get("message").and_then(Value::as_str).unwrap_or("");
            if message.is_empty() {
                Err(ChannelError::transient(format!("Discord answered with an error ({status}).")))
            } else {
                Err(ChannelError::transient(format!("Discord said: {}", super::clamp_chars(message, 200))))
            }
        }
    }
}

/// How a Gateway close ends the connection (Discord's close codes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CloseAction {
    /// Reconnect and resume the session.
    Resume,
    /// Reconnect with a new session.
    Fresh,
    /// Stop until the owner fixes something.
    Stop(ChannelError),
}

pub(crate) fn close_action(code: u16) -> CloseAction {
    match code {
        4004 => {
            CloseAction::Stop(ChannelError::auth("Discord refused the bot token. Reset the token on the Bot page and paste the new one."))
        }
        4013 | 4014 => CloseAction::Stop(ChannelError::setup(
            "Discord needs the Message Content intent. Turn it on under Privileged Gateway Intents on the Bot page.",
        )),
        4010..=4012 => CloseAction::Stop(ChannelError::setup("Discord refused how Koko connected. Update Koko and try again.")),
        4007 | 4009 => CloseAction::Fresh,
        _ => CloseAction::Resume,
    }
}

fn id_text(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_owned)
}

fn author_name(message: &Value) -> String {
    message
        .pointer("/member/nick")
        .and_then(Value::as_str)
        .or_else(|| message.pointer("/author/global_name").and_then(Value::as_str))
        .or_else(|| message.pointer("/author/username").and_then(Value::as_str))
        .unwrap_or("Someone")
        .to_owned()
}

/// Parse a `MESSAGE_CREATE` payload. `None` for bots, system messages and empty ones.
pub(crate) fn parse_message(data: &Value, bot: &BotIdentity, channel_names: &HashMap<String, String>) -> Option<InboundMessage> {
    if data.pointer("/author/bot").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    // Default messages and replies only.
    match data.get("type").and_then(Value::as_u64) {
        Some(0 | 19) | None => {}
        Some(_) => return None,
    }
    let message_id = id_text(data.get("id"))?;
    let channel_id = id_text(data.get("channel_id"))?;
    let sender_id = id_text(data.pointer("/author/id"))?;
    if sender_id == bot.user_id {
        return None;
    }
    let kind = if data.get("guild_id").is_some_and(|guild| !guild.is_null()) { ChatKind::Group } else { ChatKind::Direct };
    let content = data.get("content").and_then(Value::as_str).unwrap_or("");
    let tags = [format!("<@{}>", bot.user_id), format!("<@!{}>", bot.user_id)];
    let mentioned = data
        .get("mentions")
        .and_then(Value::as_array)
        .is_some_and(|mentions| mentions.iter().any(|user| user.get("id").and_then(Value::as_str) == Some(bot.user_id.as_str())))
        || tags.iter().any(|tag| content.contains(tag.as_str()));
    let referenced = data.get("referenced_message").filter(|value| !value.is_null());
    let replied_to_bot = referenced.and_then(|reply| reply.pointer("/author/id")).and_then(Value::as_str) == Some(bot.user_id.as_str());
    let mut text = content.to_owned();
    for tag in &tags {
        text = text.replace(tag.as_str(), " ");
    }
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let attachments: Vec<Attachment> = data
        .get("attachments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|file| {
            Some(Attachment {
                name: file.get("filename").and_then(Value::as_str).unwrap_or("file").to_owned(),
                media_type: file
                    .get("content_type")
                    .and_then(Value::as_str)
                    .map(|kind| kind.split(';').next().unwrap_or(kind).trim().to_owned())
                    .unwrap_or_else(|| "application/octet-stream".to_owned()),
                size: file.get("size").and_then(Value::as_u64),
                source: file.get("url").and_then(Value::as_str)?.to_owned(),
            })
        })
        .collect();
    if text.is_empty() && attachments.is_empty() {
        return None;
    }
    let quoted = referenced.and_then(|reply| {
        let text = reply.get("content").and_then(Value::as_str).filter(|text| !text.is_empty())?;
        Some(Quoted { author: author_name(reply), text: text.to_owned() })
    });
    Some(InboundMessage {
        provider: PalChannelProvider::Discord,
        message_key: message_id.clone(),
        kind,
        chat_id: channel_id.clone(),
        thread_id: None,
        chat_name: (kind == ChatKind::Group).then(|| channel_names.get(&channel_id).map(|name| format!("#{name}"))).flatten(),
        sender_id,
        sender_name: author_name(data),
        text,
        addressed: mentioned || replied_to_bot,
        quoted,
        attachments,
        reply: ReplyTarget { chat_id: channel_id, thread: None, reply_to: (kind == ChatKind::Group).then_some(message_id) },
    })
}

/// The body of a create-message call. Mentions in the Pal's text never ping anyone.
pub(crate) fn send_body(target: &ReplyTarget, text: &str) -> Value {
    let mut body = json!({ "content": text, "allowed_mentions": { "parse": [], "replied_user": false } });
    if let Some(reply_to) = &target.reply_to {
        body["message_reference"] = json!({ "message_id": reply_to, "fail_if_not_exists": false });
    }
    body
}

pub(crate) fn identify_payload(token: &str) -> Value {
    json!({
        "op": OP_IDENTIFY,
        "d": {
            "token": token,
            "intents": INTENTS,
            "properties": { "os": std::env::consts::OS, "browser": "koko", "device": "koko" },
        }
    })
}

pub(crate) fn resume_payload(token: &str, resume: &ResumeState) -> Value {
    json!({ "op": OP_RESUME, "d": { "token": token, "session_id": resume.session_id, "seq": resume.seq } })
}

fn gateway_url(base: &str) -> String {
    let base = base.trim_end_matches('/');
    format!("{base}/?v=10&encoding=json")
}

fn remember_channels(names: &mut HashMap<String, String>, guild: &Value) {
    for list in ["channels", "threads"] {
        for channel in guild.get(list).and_then(Value::as_array).into_iter().flatten() {
            if let (Some(id), Some(name)) = (channel.get("id").and_then(Value::as_str), channel.get("name").and_then(Value::as_str)) {
                names.insert(id.to_owned(), name.to_owned());
            }
        }
    }
}

impl Discord {
    pub(crate) fn new(token: Zeroizing<String>) -> ChannelResult<Self> {
        Ok(Self { client: http::client()?, token, resume: Mutex::new(None), channel_names: Mutex::default() })
    }

    fn auth(&self) -> String {
        format!("Bot {}", self.token.as_str())
    }

    async fn rest(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> ChannelResult<Value> {
        let url = format!("{API}{path}");
        let auth = self.auth();
        let (status, reply) = send_json(APP, || {
            let request = self.client.request(method.clone(), &url).header(reqwest::header::AUTHORIZATION, &auth);
            match body {
                Some(body) => request.json(body),
                None => request,
            }
        })
        .await?;
        rest_result(status, reply)
    }

    async fn socket_text(socket: &mut Socket, value: &Value) -> ChannelResult<()> {
        socket.send(Message::Text(value.to_string().into())).await.map_err(|_| ChannelError::transient("The Discord connection dropped."))
    }
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

#[async_trait]
impl Transport for Discord {
    async fn identify(&self) -> ChannelResult<BotIdentity> {
        let me = self.rest(reqwest::Method::GET, "/users/@me", None).await?;
        let user_id = id_text(me.get("id")).ok_or_else(|| ChannelError::transient("Discord did not say who the bot is."))?;
        let name = me.get("global_name").and_then(Value::as_str).or_else(|| me.get("username").and_then(Value::as_str)).unwrap_or("bot");
        Ok(BotIdentity { user_id, display_name: name.to_owned(), handle: None })
    }

    async fn run(&self, bot: &BotIdentity, events: &mpsc::Sender<TransportEvent>, cancel: &CancellationToken) -> ChannelResult<()> {
        let resume = locked(&self.resume).clone();
        let url = match &resume {
            Some(resume) => gateway_url(&resume.url),
            None => {
                let gateway = self.rest(reqwest::Method::GET, "/gateway/bot", None).await?;
                let base = gateway.get("url").and_then(Value::as_str).unwrap_or("wss://gateway.discord.gg");
                gateway_url(base)
            }
        };
        let (mut socket, _) = tokio::select! {
            () = cancel.cancelled() => return Ok(()),
            connected = tokio_tungstenite::connect_async(url.as_str()) => {
                connected.map_err(|_| ChannelError::transient("Could not reach the Discord Gateway. Check the internet connection."))?
            }
        };
        let mut heartbeat: Option<tokio::time::Interval> = None;
        let mut acked = true;
        let mut seq = resume.as_ref().and_then(|resume| resume.seq);
        loop {
            let tick = async {
                match heartbeat.as_mut() {
                    Some(interval) => {
                        interval.tick().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                () = cancel.cancelled() => {
                    let _ = socket.close(None).await;
                    return Ok(());
                }
                () = tick => {
                    if !acked {
                        // A zombied connection: drop it and resume.
                        let _ = socket.close(None).await;
                        return Ok(());
                    }
                    acked = false;
                    Self::socket_text(&mut socket, &json!({ "op": OP_HEARTBEAT, "d": seq })).await?;
                }
                frame = socket.next() => {
                    let frame = match frame {
                        Some(Ok(frame)) => frame,
                        Some(Err(_)) | None => return Ok(()),
                    };
                    let text = match frame {
                        Message::Text(text) => text.to_string(),
                        Message::Close(close) => {
                            let code = close.map(|close| u16::from(close.code)).unwrap_or(u16::from(CloseCode::Normal));
                            return match close_action(code) {
                                CloseAction::Resume => Ok(()),
                                CloseAction::Fresh => {
                                    *locked(&self.resume) = None;
                                    Ok(())
                                }
                                CloseAction::Stop(error) => {
                                    *locked(&self.resume) = None;
                                    Err(error)
                                }
                            };
                        }
                        Message::Ping(_) => {
                            let _ = socket.flush().await;
                            continue;
                        }
                        _ => continue,
                    };
                    let Ok(payload) = serde_json::from_str::<Value>(&text) else { continue };
                    if let Some(number) = payload.get("s").and_then(Value::as_u64) {
                        seq = Some(number);
                        if let Some(state) = locked(&self.resume).as_mut() {
                            state.seq = Some(number);
                        }
                    }
                    match payload.get("op").and_then(Value::as_u64) {
                        Some(OP_HELLO) => {
                            let every = payload.pointer("/d/heartbeat_interval").and_then(Value::as_u64).unwrap_or(41_250).max(1_000);
                            let mut interval = tokio::time::interval(Duration::from_millis(every));
                            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                            // The first tick fires at once; Discord asks for a jittered first beat, so skip it.
                            interval.reset();
                            heartbeat = Some(interval);
                            let hello = match &resume {
                                Some(resume) => resume_payload(self.token.as_str(), &ResumeState { seq, ..resume.clone() }),
                                None => identify_payload(self.token.as_str()),
                            };
                            Self::socket_text(&mut socket, &hello).await?;
                        }
                        Some(OP_HEARTBEAT) => Self::socket_text(&mut socket, &json!({ "op": OP_HEARTBEAT, "d": seq })).await?,
                        Some(OP_HEARTBEAT_ACK) => acked = true,
                        Some(OP_RECONNECT) => {
                            let _ = socket.close(None).await;
                            return Ok(());
                        }
                        Some(OP_INVALID_SESSION) => {
                            if payload.get("d").and_then(Value::as_bool) != Some(true) {
                                *locked(&self.resume) = None;
                            }
                            let _ = socket.close(None).await;
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            return Ok(());
                        }
                        Some(OP_DISPATCH) => {
                            let data = payload.get("d").cloned().unwrap_or(Value::Null);
                            match payload.get("t").and_then(Value::as_str) {
                                Some("READY") => {
                                    let session_id = data.get("session_id").and_then(Value::as_str).unwrap_or("").to_owned();
                                    let resume_url = data.get("resume_gateway_url").and_then(Value::as_str).unwrap_or("").to_owned();
                                    *locked(&self.resume) = (!session_id.is_empty() && !resume_url.is_empty())
                                        .then_some(ResumeState { session_id, url: resume_url, seq });
                                    if events.send(TransportEvent::Connected).await.is_err() {
                                        return Ok(());
                                    }
                                }
                                Some("RESUMED") => {
                                    if events.send(TransportEvent::Connected).await.is_err() {
                                        return Ok(());
                                    }
                                }
                                Some("GUILD_CREATE") => remember_channels(&mut locked(&self.channel_names), &data),
                                Some("CHANNEL_CREATE" | "CHANNEL_UPDATE" | "THREAD_CREATE" | "THREAD_UPDATE") => {
                                    if let (Some(id), Some(name)) = (data.get("id").and_then(Value::as_str), data.get("name").and_then(Value::as_str)) {
                                        locked(&self.channel_names).insert(id.to_owned(), name.to_owned());
                                    }
                                }
                                Some("MESSAGE_CREATE") => {
                                    let parsed = parse_message(&data, bot, &locked(&self.channel_names));
                                    if let Some(message) = parsed
                                        && events.send(TransportEvent::Message(Box::new(message))).await.is_err()
                                    {
                                        return Ok(());
                                    }
                                }
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    async fn send(&self, target: &ReplyTarget, text: &str) -> ChannelResult<()> {
        let path = format!("/channels/{}/messages", target.chat_id);
        self.rest(reqwest::Method::POST, &path, Some(&send_body(target, text))).await.map(|_| ())
    }

    async fn typing(&self, target: &ReplyTarget) -> ChannelResult<()> {
        let path = format!("/channels/{}/typing", target.chat_id);
        self.rest(reqwest::Method::POST, &path, None).await.map(|_| ())
    }

    async fn download(&self, attachment: &Attachment, max_bytes: usize) -> ChannelResult<Vec<u8>> {
        if attachment.size.is_some_and(|size| size as usize > max_bytes) {
            return Err(ChannelError::transient("The file is too large to pass on."));
        }
        let url = reqwest::Url::parse(&attachment.source).map_err(|_| ChannelError::transient("The file link is not valid."))?;
        let host = url.host_str().unwrap_or("");
        if url.scheme() != "https" || !(host == "cdn.discordapp.com" || host == "media.discordapp.net") {
            return Err(ChannelError::transient("The file is not on Discord's own servers."));
        }
        http::download(APP, self.client.get(url), max_bytes).await
    }

    fn text_limit(&self) -> usize {
        TEXT_LIMIT
    }

    fn typing_every(&self) -> Option<Duration> {
        Some(Duration::from_secs(8))
    }
}
