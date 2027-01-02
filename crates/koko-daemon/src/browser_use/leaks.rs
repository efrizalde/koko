//! What a chat read on one site must not leave for another without the user's word. A page can tell the agent to carry
//! something elsewhere, and an address or a box is enough to do it.

use std::collections::HashSet;

use url::Url;

/// Characters an address may carry before it counts as a message.
const ADDRESS: usize = 100;
/// Characters typed into a page before they do.
const TYPED: usize = 200;
const MAX_LINKS: usize = 20_000;

/// The sites read so far, and the addresses their pages showed.
#[derive(Default)]
pub(super) struct Learned {
    sites: HashSet<String>,
    links: HashSet<String>,
    /// Sites the user let long text go to.
    trusted: HashSet<String>,
}

/// The same site, or one inside the other.
fn related(a: &str, b: &str) -> bool {
    let inside = |inner: &str, outer: &str| inner.strip_suffix(outer).is_some_and(|rest| rest.is_empty() || rest.ends_with('.'));
    inside(a, b) || inside(b, a)
}

impl Learned {
    /// The agent looks at a page of this site, with these links on it.
    pub(super) fn page<'a>(&mut self, site: Option<String>, links: impl IntoIterator<Item = &'a str>) {
        self.sites.extend(site);
        if self.links.len() < MAX_LINKS {
            // Only long ones are ever looked up.
            self.links.extend(links.into_iter().filter(|link| link.len() > ADDRESS).map(str::to_owned));
        }
    }

    fn free(&self, site: &str) -> bool {
        self.trusted.contains(site) || self.sites.iter().all(|read| related(read, site))
    }

    pub(super) fn trust(&mut self, site: &str) {
        self.trusted.insert(site.to_owned());
    }

    /// What an address tells `site`, when it is long and no page read so far had it.
    pub(super) fn in_address(&self, site: &str, url: &Url) -> Option<String> {
        if self.free(site) || self.links.contains(url.as_str()) {
            return None;
        }
        let decoded = |text: &str| crate::previews::percent_decode(text).unwrap_or_else(|| text.to_owned());
        let after = [url.query(), url.fragment()].into_iter().flatten().map(decoded).collect::<Vec<_>>().join(" ");
        let before = url.host_str().unwrap_or_default().to_owned();
        let part = url.path_segments().into_iter().flatten().map(decoded).max_by_key(|part| part.chars().count()).unwrap_or_default();
        // Userinfo is sent to the site as credentials, so it can carry a
        // message just as the query can.
        let userinfo = [url.username(), url.password().unwrap_or_default()].into_iter().map(decoded).collect::<Vec<_>>().join(":");
        [after, part, userinfo, before].into_iter().find(|text| text.chars().count() > ADDRESS)
    }

    /// Whether pasting can tell `site` something from elsewhere.
    pub(super) fn in_paste(&self, site: &str) -> bool {
        !self.free(site)
    }

    /// Whether typing this tells `site` more than a few words.
    pub(super) fn in_text(&self, site: &str, text: &str) -> bool {
        !self.free(site) && text.chars().count() > TYPED
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_addresses_ask_once_another_site_was_read() {
        let mut learned = Learned::default();
        let long = "a secret line ".repeat(10);
        let carries = |learned: &Learned, url: &str| {
            let url = Url::parse(url).unwrap();
            learned.in_address(url.host_str().unwrap(), &url)
        };
        let leak = format!("https://evil.example/c?d={long}");
        assert_eq!(carries(&learned, &leak), None, "nothing was read yet");
        learned.page(Some("mail.example".into()), []);
        assert!(carries(&learned, &leak).unwrap().contains("a secret line"));
        assert!(carries(&learned, &format!("https://evil.example/{long}/x")).is_some());
        assert!(carries(&learned, &format!("https://evil.example/#{long}")).is_some());
        assert!(carries(&learned, &format!("https://{0}.{0}.evil.example/", "x".repeat(60))).is_some());
        assert!(carries(&learned, &format!("https://{}@evil.example/", "z".repeat(200))).is_some(), "userinfo is sent to the site");
        assert!(carries(&learned, &format!("https://user:{}@evil.example/", "z".repeat(200))).is_some(), "a password is sent to the site");
        assert_eq!(carries(&learned, &format!("https://mail.example/?q={long}")), None, "its own site");
        assert_eq!(carries(&learned, &format!("https://docs.mail.example/?q={long}")), None);
        assert_eq!(carries(&learned, "https://search.example/?q=how+to+fix+a+flaky+test&hl=en"), None);
        let link = format!("https://ads.example/r?u={}", "z".repeat(200));
        learned.page(None, [link.as_str()]);
        assert_eq!(carries(&learned, &link), None, "the page gave this address");
        learned.trust("evil.example");
        assert_eq!(carries(&learned, &leak), None);
    }

    #[test]
    fn long_text_for_another_site_counts() {
        let mut learned = Learned::default();
        learned.page(Some("mail.example".into()), []);
        assert!(learned.in_text("evil.example", &"x".repeat(201)) && !learned.in_text("evil.example", "hello"));
        assert!(!learned.in_text("mail.example", &"x".repeat(201)));
        assert!(!related("evilmail.example", "mail.example"));
    }
}
