//! Registry agents' logos (`acp.registry.icons`): the monochrome SVG each registry entry names in `icon`,
//! fetched once and kept in `<data>/cache/acp-icons/`.
//!
//! - Only icons of entries in the cached registry are fetched, by id: a client can't make the daemon fetch
//!   an address of its choosing. The registry already refuses a link that isn't HTTPS without credentials.
//! - One GET per icon, at most [`MAX_BYTES`] in [`FETCH_TIMEOUT`], served as `image/svg+xml`. What's kept is
//!   checked SVG text ([`checked_svg`]): no scripts, foreign objects, embedded or linked images, external
//!   references, entities or styles. Clients paint it as a tinted glyph (GPUIX `<svg source>`).
//! - The file name carries a hash of the icon's address, so a registry that moves an icon fetches it again.
//!   An icon that couldn't be fetched isn't asked for again until the daemon restarts.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use futures::StreamExt;
use sha2::{Digest, Sha256};

use super::registry;

/// An agent logo is a few hundred bytes to a few kilobytes; anything past this isn't one.
pub const MAX_BYTES: usize = 64 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// Icons asked for in one call.
const MAX_IDS: usize = 128;
/// Icons fetched at once.
const CONCURRENCY: usize = 6;

fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join("acp-icons")
}

fn cache_file(data_dir: &Path, id: &str, url: &str) -> PathBuf {
    let hash = Sha256::digest(url.as_bytes());
    let short: String = hash.iter().take(6).map(|byte| format!("{byte:02x}")).collect();
    cache_dir(data_dir).join(format!("{id}-{short}.svg"))
}

/// Addresses that failed this session.
fn failed() -> &'static Mutex<HashSet<String>> {
    static FAILED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FAILED.get_or_init(Default::default)
}

/// The SVG text of each asked-for registry agent that has a usable icon, by id. Agents without one, unknown
/// ids and icons that couldn't be fetched are left out; the client keeps its letter tile for them.
pub async fn icons(data_dir: &Path, ids: &[String]) -> BTreeMap<String, String> {
    let Some(cached) = registry::read_cache(data_dir) else { return BTreeMap::new() };
    let wanted: Vec<(String, String)> = ids
        .iter()
        .take(MAX_IDS)
        .filter(|id| registry::valid_id(id))
        .filter_map(|id| {
            let entry = cached.registry.agents.iter().find(|entry| &entry.id == id)?;
            Some((id.clone(), entry.icon.clone()?))
        })
        .collect();
    futures::stream::iter(wanted)
        .map(|(id, url)| async move { icon(data_dir, &id, &url).await.map(|svg| (id, svg)) })
        .buffer_unordered(CONCURRENCY)
        .filter_map(|found| async move { found })
        .collect()
        .await
}

async fn icon(data_dir: &Path, id: &str, url: &str) -> Option<String> {
    let path = cache_file(data_dir, id, url);
    if let Ok(text) = std::fs::read_to_string(&path) {
        return Some(text);
    }
    if failed().lock().expect("icon failures").contains(url) {
        return None;
    }
    match fetch(url).await {
        Ok(svg) => {
            if let Err(error) = write(&path, &svg) {
                tracing::debug!(target: "koko::acp", %error, id, "could not cache an agent icon");
            }
            Some(svg)
        }
        Err(error) => {
            tracing::debug!(target: "koko::acp", %error, id, "skipped an agent icon");
            failed().lock().expect("icon failures").insert(url.to_owned());
            None
        }
    }
}

fn write(path: &Path, svg: &str) -> Result<()> {
    std::fs::create_dir_all(path.parent().expect("has a parent"))?;
    let tmp = path.with_extension(format!("svg.{}-{}.tmp", std::process::id(), uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, svg)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

async fn fetch(url: &str) -> Result<String> {
    ensure!(reqwest::Url::parse(url).is_ok_and(|url| url.scheme() == "https"), "not an HTTPS address");
    let client = reqwest::Client::builder()
        .user_agent(format!("kokod/{}", env!("CARGO_PKG_VERSION")))
        .timeout(FETCH_TIMEOUT)
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.url().scheme() != "https" || attempt.previous().len() >= 3 { attempt.stop() } else { attempt.follow() }
        }))
        .build()?;
    let mut response = client.get(url).send().await.context("fetch the icon")?.error_for_status()?;
    let media = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
    ensure!(response.content_length().is_none_or(|length| length as usize <= MAX_BYTES), "the icon is too large");
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        body.extend_from_slice(&chunk);
        ensure!(body.len() <= MAX_BYTES, "the icon is too large");
    }
    checked_svg(&media, &body)
}

/// The icon as SVG text a client can paint, or why it isn't one: served as SVG, at most [`MAX_BYTES`], UTF-8,
/// a lone `<svg>` root, and nothing that runs, loads or embeds anything else.
pub fn checked_svg(content_type: &str, body: &[u8]) -> Result<String> {
    let media = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    ensure!(media == "image/svg+xml", "served as {media:?}, not SVG");
    ensure!(body.len() <= MAX_BYTES, "the icon is too large");
    let text = std::str::from_utf8(body).context("the icon is not UTF-8")?;
    let mut start = text.trim_start_matches('\u{feff}').trim_start();
    if let Some(rest) = start.strip_prefix("<?xml") {
        start = rest.split_once("?>").map(|(_, after)| after.trim_start()).unwrap_or_default();
    }
    // An exported file's `<!DOCTYPE svg PUBLIC …>` is dropped; one with an internal subset (`[…]`, where entities live) is not SVG we keep.
    if start.get(..9).is_some_and(|head| head.eq_ignore_ascii_case("<!doctype")) {
        let (declaration, after) = start.split_once('>').unwrap_or((start, ""));
        ensure!(!declaration.contains('['), "the icon declares entities");
        start = after.trim_start();
    }
    ensure!(start.starts_with("<svg"), "not an SVG document");
    // What's kept is the `<svg>` element alone.
    let text = start.trim_end();
    let lower = text.to_ascii_lowercase();
    for refused in
        ["<script", "<foreignobject", "<image", "<iframe", "<object", "<embed", "<style", "<!entity", "<!doctype", "javascript:", "@import"]
    {
        ensure!(!lower.contains(refused), "the icon has {refused:?}");
    }
    ensure!(!has_event_handler(&lower), "the icon has an event handler");
    // Only same-document references (`url(#clip)`, `href="#a"`). Whitespace around the `=` is
    // valid in an attribute, so `href = "https://..."` must not slip past the check.
    for (at, _) in lower.match_indices("href") {
        let Some(rest) = lower[at + 4..].trim_start().strip_prefix('=') else { continue };
        let Some(value) = rest.trim_start().strip_prefix(['"', '\'']) else { continue };
        ensure!(value.trim_start_matches(' ').starts_with('#'), "the icon refers to something outside it");
    }
    for (at, _) in lower.match_indices("url(") {
        let after = lower[at + 4..].trim_start_matches(['"', '\'', ' ']);
        ensure!(after.starts_with('#'), "the icon refers to something outside it");
    }
    Ok(text.to_owned())
}

/// An attribute such as `onload=` or `onclick =`: whitespace, `on`, letters, then `=`.
fn has_event_handler(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    lower.match_indices("on").any(|(at, _)| {
        if at == 0 || !bytes[at - 1].is_ascii_whitespace() {
            return false;
        }
        let rest = &lower[at + 2..];
        let name = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_alphabetic()).len();
        name > 0 && rest[name..].trim_start().starts_with('=')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GEMINI: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"><path fill="currentColor" d="M11 19Q12 21 12 24"/></svg>"#;

    #[test]
    fn a_registry_logo_is_kept() {
        assert_eq!(checked_svg("image/svg+xml", GEMINI.as_bytes()).unwrap(), GEMINI);
        let exported = format!(
            "<?xml version=\"1.0\" standalone=\"no\"?><!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\">{GEMINI}\n"
        );
        assert_eq!(checked_svg("image/svg+xml; charset=utf-8", exported.as_bytes()).unwrap(), GEMINI);
        let clipped = r##"<svg viewBox="0 0 16 16"><defs><clipPath id="a"><rect width="16" height="16"/></clipPath></defs><g clip-path="url(#a)"><path d="M0 0h16"/></g></svg>"##;
        assert!(checked_svg("image/svg+xml", clipped.as_bytes()).is_ok());
        let spaced = "<svg viewBox=\"0 0 16 16\"><defs><path id=\"a\" d=\"M0 0h16\"/></defs><use href = \"#a\"/></svg>";
        assert!(checked_svg("image/svg+xml", spaced.as_bytes()).is_ok());
    }

    #[test]
    fn only_svg_is_accepted() {
        assert!(checked_svg("text/html", GEMINI.as_bytes()).is_err());
        assert!(checked_svg("image/png", b"\x89PNG\r\n").is_err());
        assert!(checked_svg("", GEMINI.as_bytes()).is_err());
        assert!(checked_svg("image/svg+xml", b"<html><svg></svg></html>").is_err());
        assert!(checked_svg("image/svg+xml", &[0xff, 0xfe, 0x3c]).is_err());
    }

    #[test]
    fn a_large_icon_is_refused() {
        let padding = " ".repeat(MAX_BYTES);
        assert!(checked_svg("image/svg+xml", format!("<svg>{padding}</svg>").as_bytes()).is_err());
    }

    #[test]
    fn active_or_external_content_is_refused() {
        for svg in [
            r#"<svg><script>alert(1)</script></svg>"#,
            r#"<svg onload="alert(1)"><path d="M0 0"/></svg>"#,
            r#"<svg><foreignObject><div/></foreignObject></svg>"#,
            r#"<svg><image href="https://example.com/a.png"/></svg>"#,
            r#"<svg><use href="https://example.com/sprite.svg#a"/></svg>"#,
            r#"<svg><use href = "https://example.com/sprite.svg#a"/></svg>"#,
            "<svg><use xlink:href\t=\n'https://example.com/sprite.svg#a'/></svg>",
            r#"<svg><path fill="url(https://example.com/x)" d="M0 0"/></svg>"#,
            r#"<svg><style>@import url(https://example.com/a.css);</style></svg>"#,
            r#"<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>"#,
            r#"<svg><a href="javascript:alert(1)"><path d="M0 0"/></a></svg>"#,
        ] {
            assert!(checked_svg("image/svg+xml", svg.as_bytes()).is_err(), "{svg}");
        }
    }
}
