//! A connection's bot tokens, kept only in the daemon's encrypted secret store
//! (`secret_store.rs`) under `pal.channel.<connection id>.<kind>`. Nothing here returns
//! a token to a client or writes one to a log, the Pals database or memory; reads for
//! clients say only whether each token is set.

use koko_protocol::{PAL_CHANNEL_TOKEN_MAX_BYTES, PalChannelId, PalChannelProvider, PalChannelSecretState, PalChannelSecrets};
use zeroize::Zeroizing;

use super::super::{PalError, PalResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TokenKind {
    /// Slack `xoxb-`, Telegram's BotFather token, or the Discord bot token.
    Bot,
    /// Slack's app-level `xapp-` token for Socket Mode.
    App,
}

impl TokenKind {
    fn suffix(self) -> &'static str {
        match self {
            TokenKind::Bot => "bot_token",
            TokenKind::App => "app_token",
        }
    }
}

/// The secret store name of one token.
pub(crate) fn name(id: PalChannelId, kind: TokenKind) -> String {
    format!("pal.channel.{id}.{}", kind.suffix())
}

/// The prefix every chat-app token name starts with.
pub(crate) const NAME_PREFIX: &str = "pal.channel.";

/// The tokens a connection runs with, wiped from memory when dropped.
pub(crate) struct Tokens {
    pub bot: Zeroizing<String>,
    pub app: Option<Zeroizing<String>>,
}

impl std::fmt::Debug for Tokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Tokens(<redacted>)")
    }
}

/// Check a pasted token's shape, so a token pasted into the wrong box is caught early.
pub(crate) fn check(provider: PalChannelProvider, kind: TokenKind, token: &str) -> PalResult<()> {
    if token.len() > PAL_CHANNEL_TOKEN_MAX_BYTES {
        return Err(PalError::Invalid("That token is too long. Copy it again.".into()));
    }
    if token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(PalError::Invalid("That token has spaces in it. Copy it again.".into()));
    }
    let ok = match (provider, kind) {
        (PalChannelProvider::Slack, TokenKind::Bot) => token.starts_with("xoxb-"),
        (PalChannelProvider::Slack, TokenKind::App) => token.starts_with("xapp-"),
        (PalChannelProvider::Telegram, _) => {
            token.split_once(':').is_some_and(|(id, rest)| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) && rest.len() >= 20)
        }
        (PalChannelProvider::Discord, _) => token.len() >= 50 && token.matches('.').count() >= 2,
    };
    if !ok {
        let hint = match (provider, kind) {
            (PalChannelProvider::Slack, TokenKind::Bot) => "The Slack bot token starts with xoxb-.",
            (PalChannelProvider::Slack, TokenKind::App) => "The Slack app-level token starts with xapp-.",
            (PalChannelProvider::Telegram, _) => "The Telegram token looks like 123456:ABC... and comes from BotFather.",
            (PalChannelProvider::Discord, _) => "The Discord token is on the Bot page of your app, under Reset Token.",
        };
        return Err(PalError::Invalid(format!("That does not look like the right token. {hint}")));
    }
    Ok(())
}

/// Store a token, or remove it when `token` is empty.
pub(crate) fn store(id: PalChannelId, provider: PalChannelProvider, kind: TokenKind, token: &str) -> PalResult<()> {
    let token = token.trim();
    let name = name(id, kind);
    if token.is_empty() {
        return backend::delete(&name).map_err(|error| PalError::Internal(format!("Could not remove the token: {error}")));
    }
    check(provider, kind, token)?;
    backend::put(&name, token).map_err(|error| PalError::Internal(format!("Could not save the token: {error}")))
}

fn state(id: PalChannelId, kind: TokenKind) -> PalChannelSecretState {
    if backend::contains(&name(id, kind)) { PalChannelSecretState::Set } else { PalChannelSecretState::Missing }
}

pub(crate) fn states(id: PalChannelId, provider: PalChannelProvider) -> PalChannelSecrets {
    PalChannelSecrets { bot_token: state(id, TokenKind::Bot), app_token: provider.needs_app_token().then(|| state(id, TokenKind::App)) }
}

/// Every token the provider needs is stored.
pub(crate) fn complete(id: PalChannelId, provider: PalChannelProvider) -> bool {
    let states = states(id, provider);
    states.bot_token == PalChannelSecretState::Set && states.app_token.is_none_or(|app| app == PalChannelSecretState::Set)
}

/// The tokens to connect with, or a plain reason they are missing.
pub(crate) fn load(id: PalChannelId, provider: PalChannelProvider) -> Result<Tokens, String> {
    let read = |kind| backend::get(&name(id, kind)).map_err(|error| error.to_string());
    let bot = read(TokenKind::Bot)?.ok_or_else(|| format!("Paste the {} bot token.", provider.label()))?;
    let app = if provider.needs_app_token() {
        Some(read(TokenKind::App)?.ok_or_else(|| "Paste the Slack app-level token (xapp-).".to_owned())?)
    } else {
        None
    };
    Ok(Tokens { bot, app })
}

pub(crate) fn remove_all(id: PalChannelId) {
    for kind in [TokenKind::Bot, TokenKind::App] {
        if let Err(error) = backend::delete(&name(id, kind)) {
            tracing::warn!(channel_id = %id, %error, "could not remove a deleted chat app connection's token");
        }
    }
}

/// Remove tokens whose connection is gone (its Pal was deleted with it).
pub(crate) fn remove_orphans(known: &[PalChannelId]) {
    for name in backend::names() {
        let Some(rest) = name.strip_prefix(NAME_PREFIX) else { continue };
        let Some((id, _)) = rest.split_once('.') else { continue };
        let Ok(id) = uuid::Uuid::parse_str(id) else { continue };
        if !known.contains(&id) {
            remove_all(id);
        }
    }
}

#[cfg(not(test))]
mod backend {
    use anyhow::{Context, Result};
    use zeroize::Zeroizing;

    fn store() -> Result<crate::secret_store::SecretStore> {
        crate::secret_store::installed().context("Koko's secret store is not available on this computer.")
    }

    pub(super) fn get(name: &str) -> Result<Option<Zeroizing<String>>> {
        Ok(store()?.get(name)?.map(|value| Zeroizing::new(value.expose().to_owned())))
    }

    pub(super) fn contains(name: &str) -> bool {
        crate::secret_store::installed().is_some_and(|store| store.contains(name).unwrap_or(false))
    }

    pub(super) fn put(name: &str, value: &str) -> Result<()> {
        store()?.put(name, value, &crate::secret_store::SecretSource::Local)
    }

    pub(super) fn delete(name: &str) -> Result<()> {
        if let Some(store) = crate::secret_store::installed() {
            store.delete(name)?;
        }
        Ok(())
    }

    pub(super) fn names() -> Vec<String> {
        crate::secret_store::installed()
            .and_then(|store| store.list().ok())
            .map(|list| list.into_iter().map(|info| info.name).collect())
            .unwrap_or_default()
    }
}

/// Tests keep tokens in a map instead of the machine's secret store.
#[cfg(test)]
pub(crate) mod backend {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use anyhow::Result;
    use zeroize::Zeroizing;

    static VALUES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    fn with<T>(work: impl FnOnce(&mut HashMap<String, String>) -> T) -> T {
        let mut guard = VALUES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        work(guard.get_or_insert_with(HashMap::new))
    }

    pub(crate) fn get(name: &str) -> Result<Option<Zeroizing<String>>> {
        Ok(with(|values| values.get(name).cloned().map(Zeroizing::new)))
    }

    pub(crate) fn contains(name: &str) -> bool {
        with(|values| values.contains_key(name))
    }

    pub(crate) fn put(name: &str, value: &str) -> Result<()> {
        with(|values| values.insert(name.to_owned(), value.to_owned()));
        Ok(())
    }

    pub(crate) fn delete(name: &str) -> Result<()> {
        with(|values| values.remove(name));
        Ok(())
    }

    pub(crate) fn names() -> Vec<String> {
        with(|values| values.keys().cloned().collect())
    }
}
