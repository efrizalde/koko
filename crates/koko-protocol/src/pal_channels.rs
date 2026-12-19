//! Koko Pals chat apps (#248): talk to a Pal from Slack, Telegram or Discord.
//!
//! A channel connection joins one Pal to one bot on one chat app. Every connection is
//! outbound only, so the owner hosts nothing public: Slack through Socket Mode, Telegram
//! through Bot API long polling, Discord through the Gateway. Bot tokens are given once
//! with `pals.channels.set_secrets` and live only in the daemon's secret store; reads
//! say only whether each one is set.
//!
//! Each chat (a direct message, a group or a channel, a thread) gets its own
//! conversation with the Pal (its "lane"), keyed by a hash of the chat's ids. Messages
//! from anyone but the owner are guest turns: the Pal answers without the owner's
//! "About you" memory in its prompt, and its memory tool refuses every call unless the
//! owner allowed guests to write memory for this connection.
//!
//! The behavior follows the chat-app channel design of Cindy
//! (<https://github.com/makecindy/cindy>, Apache-2.0); see `THIRD_PARTY_NOTICES.md`.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::pals::PalId;

pub type PalChannelId = uuid::Uuid;

/// Notification sent after a connection was created, edited, deleted, or its status changed.
/// Clients re-read `pals.channels.list`.
pub const PAL_CHANNELS_CHANGED_NOTIFICATION: &str = "pals.channels.changed";

/// Longest connection label, in characters.
pub const PAL_CHANNEL_LABEL_MAX_CHARS: usize = 60;
/// Most owner ids, listed users or allowed chats on one connection.
pub const PAL_CHANNEL_MAX_IDS: usize = 100;
/// Longest single id, in characters.
pub const PAL_CHANNEL_ID_MAX_CHARS: usize = 64;
/// Longest bot token, in bytes.
pub const PAL_CHANNEL_TOKEN_MAX_BYTES: usize = 4096;
/// Fewest, default and most guest replies in a row before the Pal waits for the owner.
pub const PAL_CHANNEL_GUEST_LIMIT_MIN: u32 = 1;
pub const PAL_CHANNEL_GUEST_LIMIT_DEFAULT: u32 = 5;
pub const PAL_CHANNEL_GUEST_LIMIT_MAX: u32 = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelProvider {
    Slack,
    Telegram,
    Discord,
}

impl PalChannelProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Slack => "slack",
            Self::Telegram => "telegram",
            Self::Discord => "discord",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "slack" => Some(Self::Slack),
            "telegram" => Some(Self::Telegram),
            "discord" => Some(Self::Discord),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Slack => "Slack",
            Self::Telegram => "Telegram",
            Self::Discord => "Discord",
        }
    }

    /// Slack needs an app-level token for Socket Mode besides the bot token.
    pub fn needs_app_token(self) -> bool {
        matches!(self, Self::Slack)
    }
}

/// Whether the connection is running right now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelStatus {
    Connecting,
    Connected,
    /// It stopped on a problem; `status_reason` says what, in plain words.
    Error,
    /// Turned off, missing a token, or its Pal is not active.
    #[default]
    Stopped,
}

/// Who besides the owner may talk to the Pal through this connection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelAudience {
    /// Only the owner ids.
    #[default]
    Owner,
    /// The owner and the users in `allowed_user_ids`, in direct messages and allowed chats.
    Listed,
    /// The owner, listed users in direct messages, and anyone in an allowed chat.
    Anyone,
}

/// When the Pal answers in a group chat or channel. Direct messages always get an answer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelGroupReplies {
    /// Only when someone mentions the bot or replies to it.
    #[default]
    Mentioned,
    /// Also when a short check judges that the Pal can clearly help. Silence is the default.
    Ambient,
}

/// What a guest turn may do with tools. Applies to conversations other people can talk in.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelGuestAccess {
    /// Every tool call that changes or runs something waits for the owner in Koko.
    #[default]
    AskOwner,
    /// The agent decides with its own safety checks.
    Auto,
    /// The same as the owner's own conversations.
    SameAsOwner,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PalChannelSecretState {
    Set,
    #[default]
    Missing,
}

/// Whether each token is stored. Values never leave the daemon.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelSecrets {
    pub bot_token: PalChannelSecretState,
    /// Slack only: the app-level token (`xapp-`) for Socket Mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_token: Option<PalChannelSecretState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannel {
    pub id: PalChannelId,
    pub pal_id: PalId,
    pub provider: PalChannelProvider,
    pub label: String,
    pub enabled: bool,
    #[serde(default)]
    pub status: PalChannelStatus,
    /// Why the connection is in `error` or `stopped`, in plain words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    /// The bot's own name on the platform, once it connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    /// The owner's user id(s) on this platform. Their messages are owner turns.
    #[serde(default)]
    pub owner_user_ids: Vec<String>,
    #[serde(default)]
    pub audience: PalChannelAudience,
    /// Users who may talk to the Pal when `audience` is `listed` or `anyone`.
    #[serde(default)]
    pub allowed_user_ids: Vec<String>,
    /// Group chats and channels the Pal may talk in. Empty: only the owner, anywhere.
    #[serde(default)]
    pub allowed_chat_ids: Vec<String>,
    #[serde(default)]
    pub group_replies: PalChannelGroupReplies,
    #[serde(default)]
    pub guest_access: PalChannelGuestAccess,
    /// Guests may use the Pal's own memory (never "About you"). Off by default.
    #[serde(default)]
    pub guest_memory: bool,
    /// Guest replies in a row before the Pal waits for the owner to speak.
    pub guest_reply_limit: u32,
    pub secrets: PalChannelSecrets,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Payload of [`PAL_CHANNELS_CHANGED_NOTIFICATION`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsChangedNotification {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<PalChannelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pal_id: Option<PalId>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsListParams {
    /// Only this Pal's connections. Absent: every connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pal_id: Option<PalId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsListResult {
    /// Oldest first.
    pub channels: Vec<PalChannel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelIdParams {
    pub channel_id: PalChannelId,
}

/// A new connection. It starts turned off; set the tokens, then turn it on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsCreateParams {
    pub pal_id: PalId,
    pub provider: PalChannelProvider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owner_user_ids: Vec<String>,
}

/// Changes to a connection. Absent fields stay as they are; lists replace the whole list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsUpdateParams {
    pub channel_id: PalChannelId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PalChannelAudience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_user_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_chat_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_replies: Option<PalChannelGroupReplies>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_access: Option<PalChannelGuestAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_memory: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_reply_limit: Option<u32>,
}

/// Store or remove the connection's tokens. An absent field stays as it is; an empty
/// string removes that token. The answer says only whether each one is set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelsSetSecretsParams {
    pub channel_id: PalChannelId,
    /// Slack `xoxb-`, the Telegram token from BotFather, or the Discord bot token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_token: Option<String>,
    /// Slack only: the app-level `xapp-` token with `connections:write`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_token: Option<String>,
}

/// The result of checking a connection's tokens with the platform.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PalChannelTestResult {
    pub ok: bool,
    /// The bot's own name on the platform, when the check reached it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    /// What is wrong, in plain words, when `ok` is false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}
