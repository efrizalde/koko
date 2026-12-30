//! What the agent reads of a page: controls and text in reading order, one line each, with `@N`
//! references that stay the same while the element lives, and the difference between two reads.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use serde::Deserialize;
use url::Url;

use super::engine::clip;

pub(super) const DEFAULT_ROWS: usize = 120;
pub(super) const MAX_ROWS: usize = 500;
/// Rows of the page that come back with an open or a navigation.
pub(super) const GLANCE_ROWS: usize = 50;
/// One result's page content, whatever its rows.
const MAX_CHARS: usize = 20_000;
const MAX_CHANGES: usize = 40;
const MAX_REMOVED: usize = 6;

/// One line of `page.js`'s list.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub(super) struct Row {
    #[serde(rename = "i")]
    pub id: Option<u64>,
    #[serde(rename = "r")]
    pub role: String,
    #[serde(rename = "n")]
    pub name: String,
    #[serde(rename = "v")]
    pub value: Option<String>,
    #[serde(rename = "s")]
    pub states: Vec<String>,
    #[serde(rename = "l")]
    pub level: Option<u8>,
    #[serde(rename = "h")]
    pub href: Option<String>,
    #[serde(rename = "o")]
    pub options: Vec<String>,
    #[serde(rename = "c")]
    pub option_count: usize,
    /// Inside an open dialog, which covers the rest.
    #[serde(rename = "m")]
    pub modal: bool,
    #[serde(rename = "p")]
    pub in_view: bool,
    /// Where the row comes from, an index into [`Snapshot::frames`].
    #[serde(skip)]
    pub frame: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct FramePage {
    pub url: String,
    pub title: String,
    pub rows: Vec<Row>,
    pub truncated: bool,
    /// Scroll position and size of the document: left, top, width, height.
    pub scroll: [f64; 4],
    pub view: [f64; 2],
    pub ready: String,
}

/// A frame whose rows are in a snapshot, and the document it held.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct FrameKey {
    pub id: String,
    pub session: String,
    pub world: i64,
}

#[derive(Debug, Clone, Default)]
pub(super) struct Snapshot {
    pub url: String,
    pub title: String,
    pub rows: Vec<Row>,
    pub frames: Vec<FrameKey>,
    pub truncated: bool,
    pub scroll: [f64; 4],
    pub view: [f64; 2],
    pub epoch: u64,
}

/// An element a reference names.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Element {
    pub frame: FrameKey,
    pub id: u64,
}

/// The references of one chat. A number names one element for good and is never given to another.
#[derive(Debug, Default)]
pub(super) struct Refs {
    by_element: HashMap<(u32, Element), u32>,
    by_ref: HashMap<u32, Known>,
    next: u32,
}

/// What a reference stood for when it was last listed, so it can be found again when the page redraws it.
#[derive(Debug, Clone)]
pub(super) struct Known {
    pub tab: u32,
    pub element: Element,
    pub role: String,
    pub name: String,
}

impl Refs {
    fn assign(&mut self, tab: u32, element: Element, row: &Row) -> u32 {
        let reference = *self.by_element.entry((tab, element.clone())).or_insert_with(|| {
            self.next += 1;
            self.next
        });
        self.by_ref.insert(reference, Known { tab, element, role: row.role.clone(), name: row.name.clone() });
        reference
    }

    pub(super) fn of(&self, tab: u32, element: &Element) -> Option<u32> {
        self.by_element.get(&(tab, element.clone())).copied()
    }

    pub(super) fn get(&self, reference: u32) -> Option<&Known> {
        self.by_ref.get(&reference)
    }

    /// The page drew the element again: the reference moves on to its successor.
    pub(super) fn follow(&mut self, reference: u32, element: Element) {
        if let Some(known) = self.by_ref.get_mut(&reference) {
            self.by_element.remove(&(known.tab, known.element.clone()));
            known.element = element.clone();
            self.by_element.insert((known.tab, element), reference);
        }
    }

    /// A tab shows another document: its references are gone.
    pub(super) fn forget_tab(&mut self, tab: u32) {
        self.by_element.retain(|(owner, _), _| *owner != tab);
        self.by_ref.retain(|_, known| known.tab != tab);
    }
}

/// Parse `@12` or `12`.
pub(super) fn parse_ref(text: &str) -> Option<u32> {
    text.trim().trim_start_matches('@').parse().ok().filter(|reference| *reference > 0)
}

impl Snapshot {
    // Only visible challenge prompts. A site can include a passive captcha on every page.
    pub(super) fn human_check(&self) -> bool {
        self.rows.iter().any(|row| {
            matches!(row.role.as_str(), "text" | "checkbox" | "heading" | "button")
                && !row.states.iter().any(|state| state == "checked")
                && matches!(
                    row.name.trim().trim_end_matches('.').to_ascii_lowercase().as_str(),
                    "i'm not a robot"
                        | "i’m not a robot"
                        | "verify you are human"
                        | "verify you are human by completing the action below"
                        | "verify you are a human"
                        | "saya bukan robot"
                        | "verifikasi bahwa anda manusia"
                )
        })
    }

    pub(super) fn element(&self, row: &Row) -> Option<Element> {
        Some(Element { frame: self.frames.get(row.frame)?.clone(), id: row.id? })
    }

    /// The one row that is what this reference was: same role and name, and no other like it.
    pub(super) fn successor(&self, known: &Known) -> Option<Element> {
        let mut same = self.rows.iter().filter(|row| row.id.is_some() && row.role == known.role && row.name == known.name);
        let row = same.next().filter(|_| !known.name.is_empty())?;
        same.next().is_none().then(|| self.element(row)).flatten()
    }

    /// How far down the page the view is, in words. Empty when the page fits.
    pub(super) fn position(&self) -> String {
        let [_, top, _, height] = self.scroll;
        let view = self.view[1];
        if height <= view + 1.0 {
            return String::new();
        }
        format!(" · scrolled {}% of {:.1} screens", ((top / (height - view)) * 100.0).round().clamp(0.0, 100.0), height / view.max(1.0))
    }
}

pub(super) struct View<'a> {
    pub query: Option<&'a str>,
    pub limit: usize,
    pub offset: usize,
}

/// The page's rows as lines, with how many matched. An open dialog comes first: it is what the page waits on.
pub(super) fn render(tab: u32, page: &Snapshot, refs: &mut Refs, view: &View<'_>) -> (Vec<String>, usize) {
    let words: Vec<String> = view.query.unwrap_or_default().to_lowercase().split_whitespace().map(str::to_owned).collect();
    let wanted = |row: &&Row| {
        words.is_empty() || {
            let text = format!("{} {} {} {}", row.role, row.name, row.value.as_deref().unwrap_or(""), row.href.as_deref().unwrap_or(""))
                .to_lowercase();
            words.iter().all(|word| text.contains(word))
        }
    };
    let ordered: Vec<&Row> =
        page.rows.iter().filter(|row| row.modal).chain(page.rows.iter().filter(|row| !row.modal)).filter(wanted).collect();
    let mut lines = Vec::new();
    let mut size = 0;
    for row in ordered.iter().skip(view.offset).take(view.limit) {
        let line = line(tab, page, row, refs);
        size += line.len();
        if size > MAX_CHARS {
            break;
        }
        lines.push(line);
    }
    (lines, ordered.len())
}

fn line(tab: u32, page: &Snapshot, row: &Row, refs: &mut Refs) -> String {
    let reference = page.element(row).map(|element| refs.assign(tab, element, row));
    let mut out = match (reference, row.role.as_str(), row.level) {
        (Some(reference), "heading", Some(level)) => format!("@{reference} h{level}"),
        (Some(reference), role, _) => format!("@{reference} {role}"),
        (None, role, _) => role.to_owned(),
    };
    if !row.name.is_empty() {
        let _ = write!(out, " \"{}\"", clip(&row.name, if row.role == "text" { 300 } else { 100 }));
    }
    if let Some(value) = &row.value {
        let _ = write!(out, " = \"{}\"", clip(value, 120));
    }
    if !row.options.is_empty() {
        let more = row.option_count.saturating_sub(row.options.len());
        let _ = write!(out, " options: {}{}", row.options.join(", "), if more > 0 { format!(", +{more} more") } else { String::new() });
    }
    if let Some(href) = &row.href {
        let _ = write!(out, " → {}", clip(&short_link(&page.url, href), 100));
    }
    if !row.states.is_empty() {
        let _ = write!(out, " ({})", row.states.join(", "));
    }
    out
}

/// A link without the part it shares with the page.
fn short_link(page: &str, href: &str) -> String {
    match (Url::parse(page), Url::parse(href)) {
        (Ok(page), Ok(link)) if page.origin() == link.origin() && page.origin().is_tuple() => {
            let mut path = link.path().to_owned();
            if let Some(query) = link.query() {
                let _ = write!(path, "?{query}");
            }
            if let Some(fragment) = link.fragment() {
                let _ = write!(path, "#{fragment}");
            }
            path
        }
        _ => href.to_owned(),
    }
}

/// How a row reads: its role, name, value and states.
type Look<'a> = (&'a str, &'a str, Option<&'a str>, &'a [String]);

fn look(row: &Row) -> Look<'_> {
    (&row.role, &row.name, row.value.as_deref(), &row.states)
}

/// What changed between two reads of the same document. Things that only moved are left out.
pub(super) fn changes(tab: u32, before: &Snapshot, after: &Snapshot, refs: &mut Refs) -> Vec<String> {
    let key = |page: &Snapshot, row: &Row| page.element(row);
    let old: HashMap<Element, &Row> = before.rows.iter().filter_map(|row| Some((key(before, row)?, row))).collect();
    // A list that redraws its rows with the same words has not changed for a reader.
    let mut spare: HashMap<Look<'_>, usize> = HashMap::new();
    let new: HashSet<Element> = after.rows.iter().filter_map(|row| key(after, row)).collect();
    for row in &before.rows {
        if key(before, row).is_none_or(|element| !new.contains(&element)) {
            *spare.entry(look(row)).or_default() += 1;
        }
    }
    let mut lines = Vec::new();
    for row in &after.rows {
        let known = key(after, row).and_then(|element| old.get(&element).copied());
        match known {
            Some(was) => {
                // Focus alone follows every press.
                let settled = |row: &Row| row.states.iter().filter(|state| *state != "focused").cloned().collect::<Vec<_>>();
                if was.value != row.value || was.name != row.name || settled(was) != settled(row) {
                    let was = if was.name != row.name && row.value.is_none() {
                        format!(" (was \"{}\")", clip(&was.name, 60))
                    } else {
                        String::new()
                    };
                    lines.push(format!("~ {}{was}", line(tab, after, row, refs)));
                }
            }
            None => match spare.get_mut(&look(row)) {
                Some(count) if *count > 0 => *count -= 1,
                _ => lines.push(format!("+ {}", line(tab, after, row, refs))),
            },
        }
    }
    let mut gone = Vec::new();
    for row in &before.rows {
        if let Some(count) = spare.get_mut(&look(row))
            && *count > 0
            && key(before, row).is_none_or(|element| !new.contains(&element))
        {
            *count -= 1;
            gone.push(format!("- {} \"{}\"", row.role, clip(&row.name, 80)));
        }
    }
    if lines.len() > MAX_CHANGES {
        let more = lines.len() - MAX_CHANGES;
        lines.truncate(MAX_CHANGES);
        lines.push(format!("… {more} more changes; koko_browser_read shows the page"));
    }
    if gone.len() > MAX_REMOVED {
        let more = gone.len() - MAX_REMOVED;
        gone.truncate(MAX_REMOVED);
        gone.push(format!("- {more} more gone"));
    }
    lines.append(&mut gone);
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: Option<u64>, role: &str, name: &str) -> Row {
        Row { id, role: role.into(), name: name.into(), ..Default::default() }
    }

    #[test]
    fn human_check_needs_a_visible_prompt() {
        assert!(page(vec![row(None, "text", "I'm not a robot")]).human_check());
        assert!(page(vec![row(Some(1), "checkbox", "Saya bukan robot")]).human_check());
        assert!(page(vec![row(None, "heading", "Verify you are human.")]).human_check());
        let mut done = row(Some(1), "checkbox", "I'm not a robot");
        done.states.push("checked".into());
        assert!(!page(vec![done]).human_check());
        assert!(!page(vec![row(None, "frame", "reCAPTCHA"), row(None, "text", "How to verify you are human")]).human_check());
    }

    fn page(rows: Vec<Row>) -> Snapshot {
        Snapshot {
            url: "http://localhost:3000/a".into(),
            rows,
            frames: vec![FrameKey { id: "F".into(), session: "S".into(), world: 1 }],
            ..Default::default()
        }
    }

    fn all(page: &Snapshot, refs: &mut Refs) -> Vec<String> {
        render(1, page, refs, &View { query: None, limit: 100, offset: 0 }).0
    }

    #[test]
    fn lines_say_what_a_control_is_and_holds() {
        let mut refs = Refs::default();
        let mut heading = row(Some(1), "heading", "Sign in");
        heading.level = Some(1);
        let mut email = row(Some(2), "textbox", "Email");
        email.value = Some("a@b.c".into());
        email.states = vec!["required".into()];
        let mut link = row(Some(3), "link", "Docs");
        link.href = Some("http://localhost:3000/docs?x=1#top".into());
        let mut away = row(Some(4), "link", "Away");
        away.href = Some("https://example.com/".into());
        let mut plan = row(Some(5), "combobox", "Plan");
        plan.value = Some("Free".into());
        plan.options = vec!["Free".into(), "Pro".into()];
        plan.option_count = 5;
        let page = page(vec![heading, email, link, away, plan, row(None, "text", "Welcome back")]);
        assert_eq!(
            all(&page, &mut refs),
            [
                "@1 h1 \"Sign in\"",
                "@2 textbox \"Email\" = \"a@b.c\" (required)",
                "@3 link \"Docs\" → /docs?x=1#top",
                "@4 link \"Away\" → https://example.com/",
                "@5 combobox \"Plan\" = \"Free\" options: Free, Pro, +3 more",
                "text \"Welcome back\"",
            ]
        );
    }

    #[test]
    fn references_stay_with_their_element_and_are_never_reused() {
        let mut refs = Refs::default();
        let first = page(vec![row(Some(1), "button", "Save"), row(Some(2), "button", "Cancel")]);
        all(&first, &mut refs);
        let second = page(vec![row(Some(9), "button", "New"), row(Some(2), "button", "Cancel")]);
        assert_eq!(all(&second, &mut refs), ["@3 button \"New\"", "@2 button \"Cancel\""]);
        refs.forget_tab(1);
        assert!(refs.get(2).is_none());
        assert_eq!(all(&second, &mut refs)[0], "@4 button \"New\"");
    }

    #[test]
    fn a_redrawn_control_is_found_again_only_when_it_is_the_only_one() {
        let mut refs = Refs::default();
        all(&page(vec![row(Some(1), "button", "Save")]), &mut refs);
        let known = refs.get(1).unwrap().clone();
        assert_eq!(page(vec![row(Some(7), "button", "Save")]).successor(&known).map(|element| element.id), Some(7));
        assert!(page(vec![row(Some(7), "button", "Save"), row(Some(8), "button", "Save")]).successor(&known).is_none());
        let next = page(vec![row(Some(7), "button", "Save")]);
        refs.follow(1, next.successor(&known).unwrap());
        assert_eq!(all(&next, &mut refs), ["@1 button \"Save\""]);
    }

    #[test]
    fn changes_name_what_is_new_different_and_gone() {
        let mut refs = Refs::default();
        let mut before = page(vec![row(Some(1), "textbox", "Task"), row(None, "text", "0 items"), row(Some(2), "button", "Undo")]);
        before.rows[0].value = Some("milk".into());
        all(&before, &mut refs);
        let after = page(vec![row(Some(1), "textbox", "Task"), row(None, "text", "1 item"), row(Some(3), "checkbox", "milk")]);
        assert_eq!(
            changes(1, &before, &after, &mut refs),
            ["~ @1 textbox \"Task\"", "+ text \"1 item\"", "+ @3 checkbox \"milk\"", "- text \"0 items\"", "- button \"Undo\""]
        );
        assert!(changes(1, &after, &after, &mut refs).is_empty());
    }

    #[test]
    fn a_list_redrawn_with_the_same_words_is_no_change() {
        let mut refs = Refs::default();
        let before = page((1..50).map(|n| row(Some(n), "link", &format!("Item {n}"))).collect());
        let after = page((1..50).map(|n| row(Some(n + 100), "link", &format!("Item {n}"))).collect());
        assert!(changes(1, &before, &after, &mut refs).is_empty());
    }

    #[test]
    fn a_dialog_comes_first_and_queries_match_every_word() {
        let mut refs = Refs::default();
        let mut close = row(Some(3), "button", "Close dialog");
        close.modal = true;
        let page = page(vec![row(Some(1), "link", "Home"), row(Some(2), "button", "Close tab"), close]);
        assert!(all(&page, &mut refs)[0].contains("Close dialog"));
        let (lines, matched) = render(1, &page, &mut refs, &View { query: Some("button TAB"), limit: 10, offset: 0 });
        assert_eq!((lines.len(), matched), (1, 1));
        let (lines, matched) = render(1, &page, &mut refs, &View { query: None, limit: 1, offset: 1 });
        assert_eq!((lines[0].contains("Home"), matched), (true, 3));
    }
}
