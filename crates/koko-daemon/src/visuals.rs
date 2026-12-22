//! Inline, durable interactive HTML replies; no daemon credentials enter a page.
mod prepare;
mod preview;
use anyhow::{Result, anyhow, ensure};
use axum::{
    body::Body,
    extract::Path,
    http::{Response, StatusCode, header},
};
use koko_protocol::{methods::*, *};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

// Remote libraries/styles/images follow T3's document behavior. The opaque
// sandbox cannot access the host; connect-src excludes local daemon origins.
// HTTPS resources get no inherited Authorization header, cookies, or referrer.
pub(super) const POLICY: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https: http:; font-src data: https:; connect-src https:; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors tauri://localhost http://tauri.localhost http://localhost:1420 'self'";
const TTL: Duration = Duration::from_secs(30);
const MAX_TICKET_BYTES: usize = 64 * 1024 * 1024;
/// Widths a visual is measured at: common phones, then the 736 px standard
/// column (46rem) and the 1152 px wide column (72rem).
const MEASURE_WIDTHS: [u32; 9] = [320, 375, 430, 520, 640, 736, 860, 1000, 1152];
const MEASURE_BUDGET: Duration = Duration::from_secs(6);
/// Inline frames fit their page up to this height (the clients' `VISUAL_MAX_HEIGHT`). It only stops a page that grows
/// with its frame; viewport units, the usual cause, are refused at publish.
pub(crate) const MAX_FIT_HEIGHT: u32 = 20_000;
const MIN_HEIGHT: u32 = 80;
/// The first paint of a page published without a height and never measured.
const DEFAULT_HEIGHT: u32 = 400;

/// Refuse `vh`, `svh`, `lvh` and `dvh` in the page's CSS and scripts. An inline frame is as tall as its content, so a
/// page sized by the viewport grows each time its frame does. Prose (text between tags) may mention them, and so may
/// comments and string literals: only units that can size something are refused. In CSS that is a unit in code
/// position (outside comments, strings and `url(…)` values); in scripts it is a unit in a string that reads as CSS
/// or sits in a statement that applies styles. An unterminated comment is scanned as code, so a declaration cannot
/// hide behind one.
fn viewport_units(html: &str) -> Result<()> {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let len = bytes.len();
    let bail = |unit_pos: usize| -> anyhow::Error {
        let from = unit_pos.saturating_sub(24);
        let to = (unit_pos + 10).min(html.len());
        let snippet: String = String::from_utf8_lossy(&html.as_bytes()[from..to]).split_whitespace().collect::<Vec<_>>().join(" ");
        anyhow!(
            "Remove viewport height units (vh, svh, lvh, dvh) from the page, near “{snippet}”. Inline pages are as tall as their content, so a page sized by the viewport grows without end. Give charts and panels a fixed pixel height and let the rest follow the content."
        )
    };
    let mut i = 0;
    while i < len {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if starts_with(bytes, i, len, b"<!--") {
            i = find_subslice(bytes, i + 4, len, b"-->").map_or(len, |close| close + 3);
            continue;
        }
        let element = [(b"<style".as_slice(), b"</style".as_slice(), false), (b"<script".as_slice(), b"</script".as_slice(), true)]
            .into_iter()
            .find(|(open, _, _)| starts_with(bytes, i, len, open) && name_boundary(bytes, i + open.len(), len));
        if let Some((open, close, script)) = element {
            let content_start = tag_end(bytes, i, len);
            let mut content_end = len;
            let mut at = content_start;
            while let Some(found) = find_subslice(bytes, at, len, close) {
                if name_boundary(bytes, found + close.len(), len) {
                    content_end = found;
                    break;
                }
                at = found + close.len();
            }
            let hit =
                if script { scan_script(bytes, content_start, content_end) } else { scan_css(bytes, content_start, content_end, false) };
            if let Some(unit_pos) = hit {
                return Err(bail(unit_pos));
            }
            i = if content_end < len { tag_end(bytes, content_end, len) } else { len };
            let _ = open;
            continue;
        }
        // An ordinary tag: only its real `style` attribute is CSS. Prose that
        // merely mentions `style="…"` is not a declaration.
        let next = bytes.get(i + 1).copied();
        if next.is_some_and(|c| c.is_ascii_alphabetic() || c == b'/' || c == b'!' || c == b'?') {
            let end = tag_end(bytes, i, len);
            for (value_start, value_end) in style_attribute_values(bytes, i, end) {
                if let Some(unit_pos) = scan_css(bytes, value_start, value_end, true) {
                    return Err(bail(unit_pos));
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    Ok(())
}

fn starts_with(bytes: &[u8], at: usize, end: usize, needle: &[u8]) -> bool {
    at + needle.len() <= end && &bytes[at..at + needle.len()] == needle
}

fn find_subslice(bytes: &[u8], from: usize, end: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || from > end || end - from < needle.len() {
        return None;
    }
    bytes[from..end].windows(needle.len()).position(|window| window == needle).map(|i| from + i)
}

/// The byte after a tag name ends the name (whitespace, `/`, `>` or the end).
fn name_boundary(bytes: &[u8], at: usize, end: usize) -> bool {
    at >= end || matches!(bytes[at], b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'/' | b'>')
}

/// Index just past a tag's `>`, respecting quoted attribute values.
fn tag_end(bytes: &[u8], start: usize, end: usize) -> usize {
    let mut i = start + 1;
    while i < end {
        match bytes[i] {
            b'"' | b'\'' => {
                let quote = bytes[i];
                i += 1;
                while i < end && bytes[i] != quote {
                    i += 1;
                }
                i += 1;
            }
            b'>' => return i + 1,
            _ => i += 1,
        }
    }
    end
}

/// The value spans of a tag's `style` attributes, parsed attribute by
/// attribute so `style=` inside another attribute's value is not mistaken
/// for a declaration.
fn style_attribute_values(bytes: &[u8], tag_start: usize, tag_end: usize) -> Vec<(usize, usize)> {
    let mut values = Vec::new();
    let mut i = tag_start + 1;
    if bytes.get(i) == Some(&b'/') {
        i += 1;
    }
    while i < tag_end && !matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'/' | b'>') {
        i += 1; // tag name
    }
    while i < tag_end {
        while i < tag_end && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'/') {
            i += 1;
        }
        if i >= tag_end || bytes[i] == b'>' {
            break;
        }
        let name_start = i;
        while i < tag_end && !matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'=' | b'/' | b'>') {
            i += 1;
        }
        let is_style = &bytes[name_start..i] == b"style";
        while i < tag_end && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            continue;
        }
        i += 1;
        while i < tag_end && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
            i += 1;
        }
        let (value_start, value_end) = match bytes.get(i) {
            Some(&q @ (b'"' | b'\'')) => {
                let start = i + 1;
                let mut j = start;
                while j < tag_end && bytes[j] != q {
                    j += 1;
                }
                i = (j + 1).min(tag_end);
                (start, j)
            }
            _ => {
                let start = i;
                while i < tag_end && !matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c | b'>') {
                    i += 1;
                }
                (start, i)
            }
        };
        if is_style {
            values.push((value_start, value_end));
        }
    }
    values
}

/// Find a viewport height unit in a decoded byte stream: a number right
/// before the unit (`100vh`, `.5dvh`), optionally with the s/l/d prefix, and
/// a boundary after it. Returns the unit's absolute position.
fn find_viewport_unit(stream: &[(u8, usize)]) -> Option<usize> {
    for i in 0..stream.len() {
        if stream[i].0 != b'v' || stream.get(i + 1).map(|entry| entry.0) != Some(b'h') {
            continue;
        }
        let unit_start = if i > 0 && matches!(stream[i - 1].0, b's' | b'l' | b'd') { i - 1 } else { i };
        let digit = unit_start > 0 && stream[unit_start - 1].0.is_ascii_digit();
        let boundary = !stream.get(i + 2).is_some_and(|entry| entry.0.is_ascii_alphanumeric() || entry.0 == b'_' || entry.0 == b'-');
        if digit && boundary {
            return Some(stream[unit_start].1);
        }
    }
    None
}

/// Scan CSS for a viewport unit in code position. Comments, strings and
/// `url(…)` values are skipped (each leaving a separator, so a number and a
/// unit split by a comment do not join into a length), backslash escapes are
/// decoded, and an unterminated comment leaves the rest as code. In a
/// `style` attribute value, numeric character references are decoded too,
/// as the browser decodes them before parsing the declarations.
fn scan_css(bytes: &[u8], start: usize, end: usize, attribute: bool) -> Option<usize> {
    let mut stream: Vec<(u8, usize)> = Vec::new();
    let mut i = start;
    while i < end {
        let c = bytes[i];
        if c == b'/' && i + 1 < end && bytes[i + 1] == b'*' {
            match find_subslice(bytes, i + 2, end, b"*/") {
                Some(close) => {
                    stream.push((b' ', i));
                    i = close + 2;
                }
                None => i += 2,
            }
        } else if c == b'"' || c == b'\'' {
            stream.push((b' ', i));
            i = skip_css_string(bytes, i, end);
        } else if c == b'\\' {
            let (decoded, next) = css_escape(bytes, i, end);
            stream.push((decoded, i));
            i = next;
        } else if attribute && c == b'&' {
            match numeric_reference(bytes, i, end) {
                Some((decoded, next)) => {
                    stream.push((decoded, i));
                    i = next;
                }
                None => {
                    stream.push((c, i));
                    i += 1;
                }
            }
        } else if c == b'u'
            && starts_with(bytes, i, end, b"url(")
            && !stream.last().is_some_and(|entry| entry.0.is_ascii_alphanumeric() || entry.0 == b'_' || entry.0 == b'-' || entry.0 >= 0x80)
        {
            stream.push((b' ', i));
            i = skip_css_url(bytes, i, end);
        } else {
            stream.push((c, i));
            i += 1;
        }
    }
    find_viewport_unit(&stream)
}

/// Skip a CSS string starting at its quote. A newline ends a bad string, as
/// in CSS tokenization, so a declaration after it is still scanned.
fn skip_css_string(bytes: &[u8], start: usize, end: usize) -> usize {
    let quote = bytes[start];
    let mut i = start + 1;
    while i < end {
        match bytes[i] {
            b'\\' => i = (i + 2).min(end),
            b'\n' => return i,
            c if c == quote => return i + 1,
            _ => i += 1,
        }
    }
    end
}

/// Skip a `url(…)` value starting at the `u`: its contents name a resource,
/// they do not size anything, and a slash inside one is not a comment.
fn skip_css_url(bytes: &[u8], start: usize, end: usize) -> usize {
    let mut i = start + 4;
    while i < end && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
        i += 1;
    }
    if i < end && matches!(bytes[i], b'"' | b'\'') {
        i = skip_css_string(bytes, i, end);
    }
    while i < end {
        match bytes[i] {
            b'\\' => i = (i + 2).min(end),
            b')' => return i + 1,
            _ => i += 1,
        }
    }
    end
}

/// Decode one CSS backslash escape at `start` to the byte it contributes
/// (lowercase ASCII, or a space for anything else) and the next index.
fn css_escape(bytes: &[u8], start: usize, end: usize) -> (u8, usize) {
    let mut i = start + 1;
    if i >= end {
        return (b' ', i);
    }
    let c = bytes[i];
    if matches!(c, b'\n' | b'\r' | 0x0c) {
        if c == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            i += 1;
        }
        return (b' ', i + 1);
    }
    if c.is_ascii_hexdigit() {
        let mut value: u32 = 0;
        let mut digits = 0;
        while digits < 6 && i < end && bytes[i].is_ascii_hexdigit() {
            value = value * 16 + (bytes[i] as char).to_digit(16).unwrap_or(0);
            i += 1;
            digits += 1;
        }
        if i < end && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
            if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
                i += 1;
            }
            i += 1;
        }
        let decoded = if (1..128).contains(&value) { (value as u8).to_ascii_lowercase() } else { b' ' };
        return (decoded, i);
    }
    (c.to_ascii_lowercase(), i + 1)
}

/// Decode a numeric character reference (`&#118;`, `&#x76;`) at `start`.
fn numeric_reference(bytes: &[u8], start: usize, end: usize) -> Option<(u8, usize)> {
    if !starts_with(bytes, start, end, b"&#") {
        return None;
    }
    let mut i = start + 2;
    let hex = bytes.get(i) == Some(&b'x');
    if hex {
        i += 1;
    }
    let digits_start = i;
    let mut value: u32 = 0;
    while i < end {
        let Some(digit) = (bytes[i] as char).to_digit(if hex { 16 } else { 10 }) else {
            break;
        };
        value = value.checked_mul(if hex { 16 } else { 10 })?.checked_add(digit)?;
        i += 1;
        if i - digits_start > 8 {
            return None;
        }
    }
    if i == digits_start || bytes.get(i) != Some(&b';') {
        return None;
    }
    let decoded = if (1..128).contains(&value) { (value as u8).to_ascii_lowercase() } else { b' ' };
    Some((decoded, i + 1))
}

struct JsString {
    /// Raw text spans of the literal (several for a template with `${…}`).
    parts: Vec<(usize, usize)>,
    template: bool,
    /// Start of the statement the literal sits in.
    stmt_start: usize,
    /// End of the literal, for statement grouping.
    end: usize,
}

/// Scan a script for a viewport unit that can size something: a unit in a
/// string that reads as a CSS declaration, or in a statement that applies
/// styles. Units in comments, regex literals and plain label strings are
/// ignored. Strings in one statement are also read joined, so a unit built
/// by concatenation is still caught.
fn scan_script(bytes: &[u8], start: usize, end: usize) -> Option<usize> {
    let mut strings: Vec<JsString> = Vec::new();
    let mut boundaries: Vec<usize> = Vec::new();
    lex_js(bytes, start, end, start, &mut strings, &mut boundaries, false);
    let mut index = 0;
    while index < strings.len() {
        let stmt_start = strings[index].stmt_start;
        let stmt_end = boundaries.iter().copied().filter(|&boundary| boundary > strings[index].end).min().unwrap_or(end);
        let mut group_end = index;
        let mut stream: Vec<(u8, usize)> = Vec::new();
        while group_end < strings.len() && strings[group_end].stmt_start == stmt_start {
            for &(part_start, part_end) in &strings[group_end].parts {
                if strings[group_end].template && !stream.is_empty() {
                    stream.push((b' ', part_start));
                }
                decode_js_string(bytes, part_start, part_end, &mut stream);
            }
            group_end += 1;
        }
        if let Some(unit_pos) = find_viewport_unit(&stream) {
            let unit_index = stream.iter().position(|entry| entry.1 == unit_pos).unwrap_or(0);
            let text: Vec<u8> = stream.iter().map(|entry| entry.0).collect();
            if css_declaration_at(&text, unit_index)
                || statement_applies_styles(bytes, stmt_start, stmt_end, &strings[index..group_end], &text)
            {
                return Some(unit_pos);
            }
        }
        index = group_end;
    }
    None
}

/// Whether the unit at `unit_index` sits in a CSS declaration: in the same
/// `;`/`{}`-bounded span, a property name and colon before it, and a value
/// that begins as a length (a number, or a length function such as
/// `calc(…)`). A URL's scheme colon is not a declaration: its value begins
/// with `//`, and a `url(…)` value is a resource name, not a length.
fn css_declaration_at(text: &[u8], unit_index: usize) -> bool {
    let mut span_start = 0;
    for i in (0..unit_index).rev() {
        if matches!(text[i], b';' | b'{' | b'}') {
            span_start = i + 1;
            break;
        }
    }
    let Some(colon) = text[span_start..unit_index].iter().position(|&c| c == b':').map(|offset| span_start + offset) else {
        return false;
    };
    let mut name_end = colon;
    while name_end > span_start && matches!(text[name_end - 1], b' ' | b'\t' | b'\n' | b'\r') {
        name_end -= 1;
    }
    let mut name_start = name_end;
    while name_start > span_start
        && (text[name_start - 1].is_ascii_alphanumeric() || text[name_start - 1] == b'-' || text[name_start - 1] == b'_')
    {
        name_start -= 1;
    }
    if name_start == name_end || !(text[name_start].is_ascii_alphabetic() || text[name_start] == b'-') {
        return false;
    }
    if name_start > span_start && !matches!(text[name_start - 1], b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b'`' | b'(' | b',') {
        return false;
    }
    let value = &text[colon + 1..unit_index];
    let mut depth = 0usize;
    let mut previous = 0u8;
    for &c in value {
        match c {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b'/' if depth == 0 && previous == b'/' => return false,
            _ => {}
        }
        previous = c;
    }
    let mut first = 0;
    while first < value.len() && matches!(value[first], b' ' | b'\t' | b'\n' | b'\r') {
        first += 1;
    }
    let value = &value[first..];
    if value.is_empty() {
        return false;
    }
    if value[0].is_ascii_digit() || value[0] == b'.' || value[0] == b'-' {
        return true;
    }
    let mut ident_end = 0;
    while ident_end < value.len() && (value[ident_end].is_ascii_alphanumeric() || value[ident_end] == b'-') {
        ident_end += 1;
    }
    value.get(ident_end) == Some(&b'(')
        && matches!(
            &value[..ident_end],
            b"calc"
                | b"var"
                | b"min"
                | b"max"
                | b"clamp"
                | b"env"
                | b"attr"
                | b"round"
                | b"mod"
                | b"rem"
                | b"sin"
                | b"cos"
                | b"tan"
                | b"asin"
                | b"acos"
                | b"atan"
                | b"atan2"
                | b"pow"
                | b"sqrt"
                | b"hypot"
                | b"log"
                | b"exp"
                | b"abs"
                | b"sign"
        )
}

/// Whether a statement applies styles, judged from its code with string
/// contents blanked out: a style API in the code, or a height-named key
/// receiving a length-shaped string.
fn statement_applies_styles(bytes: &[u8], stmt_start: usize, stmt_end: usize, strings: &[JsString], joined: &[u8]) -> bool {
    let mut code: Vec<u8> = bytes[stmt_start..stmt_end].to_vec();
    for string in strings {
        for &(part_start, part_end) in &string.parts {
            for slot in &mut code[part_start - stmt_start..part_end - stmt_start] {
                *slot = b' ';
            }
        }
    }
    let has = |needle: &[u8]| find_subslice(&code, 0, code.len(), needle).is_some();
    if has(b".style")
        || has(b"csstext")
        || has(b"setproperty")
        || has(b"innerhtml")
        || has(b"outerhtml")
        || has(b"insertadjacenthtml")
        || has(b"document.write")
        || has(b"insertrule")
    {
        return true;
    }
    if has(b"setattribute")
        && strings.iter().any(|string| string.parts.len() == 1 && &bytes[string.parts[0].0..string.parts[0].1] == b"style")
    {
        return true;
    }
    if has(b"style=")
        || has(b"<style")
        || find_subslice(joined, 0, joined.len(), b"style=").is_some()
        || find_subslice(joined, 0, joined.len(), b"<style").is_some()
    {
        return true;
    }
    // A height-named key or variable receiving a bare length, as in
    // `{height: '100vh'}`.
    let mut i = 0;
    while i < code.len() {
        if code[i].is_ascii_alphabetic() || code[i] == b'_' || code[i] == b'$' {
            let name_start = i;
            while i < code.len() && (code[i].is_ascii_alphanumeric() || code[i] == b'_' || code[i] == b'$') {
                i += 1;
            }
            if code[name_start..i].ends_with(b"height") && length_shaped(joined) {
                return true;
            }
        } else {
            i += 1;
        }
    }
    false
}

/// Whether text is just a CSS length with a viewport unit, optionally
/// wrapped in `calc(…)`.
fn length_shaped(text: &[u8]) -> bool {
    let trimmed: Vec<u8> = text.iter().copied().filter(|c| !matches!(c, b' ' | b'\t' | b'\n' | b'\r')).collect();
    let inner = if trimmed.starts_with(b"calc(") && trimmed.ends_with(b")") { &trimmed[5..trimmed.len() - 1] } else { &trimmed[..] };
    let mut i = 0;
    let mut digit = false;
    while i < inner.len() && (inner[i].is_ascii_digit() || inner[i] == b'.') {
        digit |= inner[i].is_ascii_digit();
        i += 1;
    }
    if !digit {
        return false;
    }
    if i < inner.len() && matches!(inner[i], b's' | b'l' | b'd') {
        i += 1;
    }
    inner[i..].starts_with(b"vh")
}

/// Decode a script string's raw span into the stream, resolving backslash
/// escapes (including `\x` and `\u`) to the characters they stand for.
fn decode_js_string(bytes: &[u8], start: usize, end: usize, stream: &mut Vec<(u8, usize)>) {
    let mut i = start;
    while i < end {
        if bytes[i] != b'\\' || i + 1 >= end {
            stream.push((bytes[i], i));
            i += 1;
            continue;
        }
        let escaped = bytes[i + 1];
        let (decoded, next) = match escaped {
            b'n' => (b'\n', i + 2),
            b'r' => (b'\r', i + 2),
            b't' => (b'\t', i + 2),
            b'b' => (8, i + 2),
            b'f' => (12, i + 2),
            b'v' => (11, i + 2),
            b'0' => (0, i + 2),
            b'\n' => (b' ', i + 2),
            b'x' => {
                let value = (i + 3 < end)
                    .then(|| (bytes[i + 2] as char).to_digit(16).zip((bytes[i + 3] as char).to_digit(16)))
                    .flatten()
                    .map(|(hi, lo)| (hi * 16 + lo) as u8);
                (value.map_or(b'x', |v| v.to_ascii_lowercase()), if value.is_some() { i + 4 } else { i + 2 })
            }
            b'u' => {
                let mut value: Option<u32> = None;
                let mut next = i + 2;
                if bytes.get(i + 2) == Some(&b'{') {
                    let mut j = i + 3;
                    let mut acc: u32 = 0;
                    while j < end && bytes[j] != b'}' {
                        match (bytes[j] as char).to_digit(16) {
                            Some(digit) => acc = acc.saturating_mul(16).saturating_add(digit),
                            None => break,
                        }
                        j += 1;
                    }
                    if j < end && bytes[j] == b'}' {
                        value = Some(acc);
                        next = j + 1;
                    }
                } else if i + 5 < end {
                    let digits: Vec<Option<u32>> = (0..4).map(|k| (bytes[i + 2 + k] as char).to_digit(16)).collect();
                    if digits.iter().all(Option::is_some) {
                        value = Some(digits.iter().fold(0, |acc, digit| acc * 16 + digit.unwrap_or(0)));
                        next = i + 6;
                    }
                }
                (value.filter(|v| (1..128).contains(v)).map_or(b'u', |v| (v as u8).to_ascii_lowercase()), next)
            }
            other => (other, i + 2),
        };
        if escaped != b'\n' {
            stream.push((decoded, i));
        }
        i = next;
    }
}

/// Lex a script span, collecting string and template literals with the
/// statement each sits in. Comments and regex literals are skipped, so a
/// slash or quote inside one cannot hide a later declaration. Inside a
/// template `${…}` (`in_template_expr`), returns just past the matching
/// `}`. An unterminated block comment leaves the rest as code.
#[allow(clippy::too_many_arguments)]
fn lex_js(
    bytes: &[u8],
    start: usize,
    end: usize,
    stmt_start: usize,
    strings: &mut Vec<JsString>,
    boundaries: &mut Vec<usize>,
    in_template_expr: bool,
) -> usize {
    let mut i = start;
    let mut stmt_start = stmt_start;
    let mut brace_depth = 0usize;
    let mut regex_allowed = true;
    let mut prev_complete = false;
    while i < end {
        let c = bytes[i];
        match c {
            b'\n' => {
                if prev_complete {
                    let mut j = i + 1;
                    while j < end && matches!(bytes[j], b' ' | b'\t' | b'\r') {
                        j += 1;
                    }
                    if j >= end
                        || !matches!(
                            bytes[j],
                            b'.' | b'(' | b'[' | b'+' | b'-' | b'*' | b'%' | b'<' | b'>' | b'=' | b'!' | b'&' | b'|' | b'?' | b':' | b','
                        )
                    {
                        stmt_start = i + 1;
                        boundaries.push(i + 1);
                        regex_allowed = true;
                        prev_complete = false;
                    }
                }
                i += 1;
            }
            b' ' | b'\t' | b'\r' | 0x0c | 0x0b => i += 1,
            b'/' => {
                if bytes.get(i + 1) == Some(&b'/') {
                    while i < end && bytes[i] != b'\n' {
                        i += 1;
                    }
                } else if bytes.get(i + 1) == Some(&b'*') {
                    match find_subslice(bytes, i + 2, end, b"*/") {
                        Some(close) => i = close + 2,
                        None => i += 2,
                    }
                } else if regex_allowed {
                    match skip_js_regex(bytes, i, end) {
                        Some(next) => {
                            i = next;
                            regex_allowed = false;
                            prev_complete = true;
                        }
                        None => {
                            i += 1;
                            prev_complete = false;
                        }
                    }
                } else {
                    i += if bytes.get(i + 1) == Some(&b'=') { 2 } else { 1 };
                    regex_allowed = true;
                    prev_complete = false;
                }
            }
            b'"' | b'\'' => {
                let content_start = i + 1;
                let mut j = content_start;
                while j < end {
                    match bytes[j] {
                        b'\\' => j = (j + 2).min(end),
                        b'\n' => break,
                        c if c == bytes[i] => break,
                        _ => j += 1,
                    }
                }
                let literal_end = if j < end && bytes[j] == bytes[i] { j + 1 } else { j };
                strings.push(JsString { parts: vec![(content_start, j)], template: false, stmt_start, end: literal_end });
                i = literal_end;
                regex_allowed = false;
                prev_complete = true;
            }
            b'`' => {
                let mut parts = Vec::new();
                let mut part_start = i + 1;
                let mut j = part_start;
                let mut literal_end = end;
                while j < end {
                    match bytes[j] {
                        b'\\' => j = (j + 2).min(end),
                        b'`' => {
                            parts.push((part_start, j));
                            literal_end = j + 1;
                            break;
                        }
                        b'$' if bytes.get(j + 1) == Some(&b'{') => {
                            parts.push((part_start, j));
                            j = lex_js(bytes, j + 2, end, stmt_start, strings, boundaries, true);
                            part_start = j;
                        }
                        _ => j += 1,
                    }
                }
                if literal_end == end && part_start < end {
                    parts.push((part_start, end));
                }
                strings.push(JsString { parts, template: true, stmt_start, end: literal_end });
                i = literal_end;
                regex_allowed = false;
                prev_complete = true;
            }
            b'{' => {
                if in_template_expr {
                    brace_depth += 1;
                }
                stmt_start = i + 1;
                boundaries.push(i + 1);
                regex_allowed = true;
                prev_complete = false;
                i += 1;
            }
            b'}' => {
                if in_template_expr {
                    if brace_depth == 0 {
                        return i + 1;
                    }
                    brace_depth -= 1;
                }
                stmt_start = i + 1;
                boundaries.push(i + 1);
                regex_allowed = false;
                prev_complete = true;
                i += 1;
            }
            b';' => {
                stmt_start = i + 1;
                boundaries.push(i + 1);
                regex_allowed = true;
                prev_complete = false;
                i += 1;
            }
            b'(' | b'[' => {
                regex_allowed = true;
                prev_complete = false;
                i += 1;
            }
            b')' | b']' => {
                regex_allowed = false;
                prev_complete = true;
                i += 1;
            }
            _ if c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c >= 0x80 => {
                let name_start = i;
                while i < end && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$' || bytes[i] >= 0x80) {
                    i += 1;
                }
                let keyword = matches!(
                    &bytes[name_start..i],
                    b"return"
                        | b"typeof"
                        | b"case"
                        | b"delete"
                        | b"void"
                        | b"in"
                        | b"of"
                        | b"instanceof"
                        | b"new"
                        | b"yield"
                        | b"await"
                        | b"else"
                        | b"do"
                );
                regex_allowed = keyword;
                prev_complete = !keyword;
            }
            _ if c.is_ascii_digit() || (c == b'.' && bytes.get(i + 1).is_some_and(|next| next.is_ascii_digit())) => {
                while i < end && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'.' || bytes[i] == b'_') {
                    i += 1;
                }
                regex_allowed = false;
                prev_complete = true;
            }
            _ => {
                regex_allowed = true;
                prev_complete = false;
                i += 1;
            }
        }
    }
    i
}

/// Skip a regex literal at `start` if one closes on the same line; a slash
/// with no closing slash on its line is division, not a regex.
fn skip_js_regex(bytes: &[u8], start: usize, end: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut in_class = false;
    while i < end && bytes[i] != b'\n' {
        match bytes[i] {
            b'\\' => i = (i + 2).min(end),
            b'[' => {
                in_class = true;
                i += 1;
            }
            b']' => {
                in_class = false;
                i += 1;
            }
            b'/' if !in_class => {
                i += 1;
                while i < end && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                return Some(i);
            }
            _ => i += 1,
        }
    }
    None
}
/// Default dark theme with Koko's own font stacks; the daemon usually shares the client's fonts.
fn measure_fragment() -> String {
    format!("#koko-theme={}", encode(&default_theme("dark")))
}
fn encode(value: &serde_json::Value) -> String {
    value
        .to_string()
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}
/// The theme a picture is pre-rendered in before any client has said what it uses.
fn default_theme(appearance: &str) -> serde_json::Value {
    let (foreground, muted, border, charts) = if appearance == "light" {
        ("#0d0d0d", "#5d5d5d", "rgba(13,13,13,0.1)", ["#0169cc", "#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"])
    } else {
        ("#fcfcfc", "#afafaf", "rgba(252,252,252,0.1)", ["#339cff", "#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"])
    };
    serde_json::json!({"appearance":appearance,"variables":{
        "--background":"transparent","--foreground":foreground,"--muted-foreground":muted,"--border":border,
        "--primary":charts[0],"--accent":charts[0],"--chart-1":charts[0],"--chart-2":charts[1],"--chart-3":charts[2],
        "--chart-4":charts[3],"--chart-5":charts[4],"--chart-6":charts[5],
        "--font-sans":"-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, sans-serif",
        "--font-mono":"\"JetBrains Mono\", \"SF Mono\", Menlo, monospace",
    }})
}
struct Ticket {
    created: Instant,
    thread: ThreadId,
    html: String,
    /// The frame's CSP header: `POLICY` for a visual, the app's own for an MCP App (`mcp_apps::frame_policy`).
    policy: String,
}
fn tickets() -> &'static Mutex<HashMap<String, Ticket>> {
    static TICKETS: OnceLock<Mutex<HashMap<String, Ticket>>> = OnceLock::new();
    TICKETS.get_or_init(Default::default)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish(
    store: &koko_store::Store,
    events: &crate::bounded_broadcast::Sender<ThreadEvent>,
    paths: &crate::config::Paths,
    thread_id: ThreadId,
    turn_id: TurnId,
    html: &str,
    title: &str,
    height: u32,
    ask: Option<VisualAsk>,
) -> Result<ThreadEvent> {
    ensure!(!title.trim().is_empty() && title.chars().count() <= 200, "Give this page a title of 1–200 characters.");
    ensure!(height == 0 || (MIN_HEIGHT..=MAX_FIT_HEIGHT).contains(&height), "Leave out height, or use 80–20,000 CSS pixels.");
    viewport_units(html)?;
    let (source, _) = prepare::prepare(html, false).await?;
    let heights =
        match tokio::time::timeout(MEASURE_BUDGET, preview::measure(&paths.root, &source, &MEASURE_WIDTHS, &measure_fragment())).await {
            Ok(Ok(heights)) => heights,
            Ok(Err(error)) => {
                tracing::warn!(%error, "publishing visual without measured heights");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!("measuring visual exceeded 6 s; publishing without heights");
                Vec::new()
            }
        };
    // The frame fits the page; `height` is only the first paint before anything is measured. Older clients cap the frame
    // at it, so it is never below what was measured.
    let measured = heights.iter().map(|entry| entry.height).max().unwrap_or(0);
    let height = if height == 0 && measured == 0 { DEFAULT_HEIGHT } else { height.max(measured).clamp(MIN_HEIGHT, MAX_FIT_HEIGHT) };
    let visual = HtmlVisual { id: uuid::Uuid::now_v7(), title: title.trim().to_owned(), height, heights, ask };
    let event = store.visual_publish_publishing(thread_id, turn_id, &visual, &source, |event| {
        let _ = events.send(event.clone());
    })?;
    prerender(paths.root.clone(), thread_id, visual.id, source);
    Ok(event)
}

// ---- transcript pictures ----

/// Bumped when the picture's rendering changes, so cached pictures are redrawn.
const SNAPSHOT_VERSION: u32 = 2;
/// A picture shows at most this much of a page (CSS pixels); a taller page shows its top until it is live. Older clients
/// read it as `HtmlSnapshotResult::clamp`; nothing is clamped or faded any more.
pub(crate) const PICTURE_MAX_HEIGHT: u32 = 6_000;
/// The reply column a picture is pre-rendered for until a client says otherwise.
const DEFAULT_SNAPSHOT_WIDTH: u32 = 736;
const SNAPSHOT_CACHE_BYTES: u64 = 256 * 1024 * 1024;

fn snapshot_root(root: &std::path::Path) -> std::path::PathBuf {
    root.join("cache/visual-snapshots")
}
fn snapshot_dir(root: &std::path::Path, thread_id: ThreadId, visual_id: uuid::Uuid) -> std::path::PathBuf {
    snapshot_root(root).join(thread_id.to_string()).join(visual_id.to_string())
}
/// The theme and width each appearance was last drawn in: new visuals are pre-rendered in them.
fn recent_themes() -> &'static Mutex<HashMap<String, (serde_json::Value, u32)>> {
    static THEMES: OnceLock<Mutex<HashMap<String, (serde_json::Value, u32)>>> = OnceLock::new();
    THEMES.get_or_init(Default::default)
}
/// One render per picture at a time; a second request waits for the first and reads its files.
fn renders() -> &'static Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>> {
    static RENDERS: OnceLock<Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    RENDERS.get_or_init(Default::default)
}
fn theme_appearance(theme: &serde_json::Value) -> Result<&str> {
    let appearance = theme.get("appearance").and_then(serde_json::Value::as_str).unwrap_or("");
    ensure!(matches!(appearance, "dark" | "light"), "Pass a theme with a dark or light appearance.");
    ensure!(theme.get("variables").is_some_and(serde_json::Value::is_object), "Pass the theme's CSS variables.");
    ensure!(theme.to_string().len() <= 32 * 1024, "The theme is larger than 32 KiB.");
    Ok(appearance)
}
fn snapshot_key(width: u32, theme: &serde_json::Value, lock: Option<&serde_json::Value>) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(format!(
        "{SNAPSHOT_VERSION}\n{width}\n{PICTURE_MAX_HEIGHT}\n{theme}\n{}",
        lock.map(serde_json::Value::to_string).unwrap_or_default()
    ));
    digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}
#[derive(serde::Serialize, serde::Deserialize)]
struct SnapshotMeta {
    height: u32,
    #[serde(default = "default_scale")]
    scale: u32,
    controls: Vec<VisualControl>,
}
fn default_scale() -> u32 {
    preview::SNAPSHOT_SCALE
}

/// Draw (or read the cached) picture of a visual. `remember` records the theme for later pre-renders.
pub(crate) async fn snapshot(
    store: &koko_store::Store,
    paths: &crate::config::Paths,
    params: HtmlSnapshotParams,
) -> Result<HtmlSnapshotResult> {
    ensure!((240..=1600).contains(&params.width), "Use a picture width of 240–1600 CSS pixels.");
    let appearance = theme_appearance(&params.theme)?.to_owned();
    if let Some(lock) = &params.lock {
        ensure!(lock.to_string().len() <= MAX_VISUAL_ANSWER_BYTES + 1024, "The answered state is too large to draw.");
    }
    if params.lock.is_none()
        && let Ok(mut themes) = recent_themes().lock()
    {
        themes.insert(appearance, (params.theme.clone(), params.width));
    }
    let source =
        store.visual_read(params.thread_id, params.visual_id)?.ok_or_else(|| anyhow!("This visual no longer exists in this thread."))?;
    render_cached(&paths.root, params.thread_id, params.visual_id, &source, params.width, &params.theme, params.lock.as_ref()).await
}

async fn render_cached(
    root: &std::path::Path,
    thread_id: ThreadId,
    visual_id: uuid::Uuid,
    source: &str,
    width: u32,
    theme: &serde_json::Value,
    lock: Option<&serde_json::Value>,
) -> Result<HtmlSnapshotResult> {
    let appearance = theme_appearance(theme)?;
    let key = snapshot_key(width, theme, lock);
    let dir = snapshot_dir(root, thread_id, visual_id);
    let gate =
        renders().lock().map_err(|_| anyhow!("The picture cannot render. Reload to try again."))?.entry(key.clone()).or_default().clone();
    let _render = gate.lock().await;
    let result = |meta: SnapshotMeta| HtmlSnapshotResult {
        key: key.clone(),
        width,
        height: meta.height,
        scale: meta.scale,
        clamped: false,
        clamp: PICTURE_MAX_HEIGHT,
        controls: meta.controls,
    };
    let meta_file = dir.join(format!("{key}.json"));
    if let Ok(bytes) = tokio::fs::read(&meta_file).await
        && let Ok(meta) = serde_json::from_slice::<SnapshotMeta>(&bytes)
        && tokio::fs::try_exists(dir.join(format!("{key}.png"))).await.unwrap_or(false)
    {
        let _ = filetime_touch(&meta_file);
        if let Ok(mut map) = renders().lock() {
            map.remove(&key);
        }
        return Ok(result(meta));
    }
    let mut fragment = format!("#koko-theme={}", encode(theme));
    if let Some(lock) = lock {
        fragment.push_str(&format!("&koko-lock={}", encode(lock)));
    }
    let picture = preview::snapshot(root, source.to_owned(), width, appearance, &fragment, PICTURE_MAX_HEIGHT).await;
    if let Ok(mut map) = renders().lock() {
        map.remove(&key);
    }
    let picture = picture?;
    tokio::fs::create_dir_all(&dir).await?;
    let meta = SnapshotMeta { height: picture.height, scale: picture.scale, controls: picture.controls };
    // The picture lands before its metadata, so a reader that finds the metadata finds the picture.
    write_atomic(&dir.join(format!("{key}.png")), &picture.png).await?;
    write_atomic(&meta_file, &serde_json::to_vec(&meta)?).await?;
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || prune_snapshots(&snapshot_root(&root), SNAPSHOT_CACHE_BYTES));
    Ok(result(meta))
}
async fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    tokio::fs::write(&temp, bytes).await?;
    tokio::fs::rename(&temp, path).await?;
    Ok(())
}
fn filetime_touch(path: &std::path::Path) -> std::io::Result<()> {
    std::fs::File::options().append(true).open(path)?.set_modified(std::time::SystemTime::now())
}
/// Oldest visual folders first, until the cache fits `budget`.
fn prune_snapshots(root: &std::path::Path, budget: u64) {
    let mut folders = Vec::new();
    for thread in std::fs::read_dir(root).into_iter().flatten().flatten() {
        for visual in std::fs::read_dir(thread.path()).into_iter().flatten().flatten() {
            let (mut size, mut newest) = (0, std::time::SystemTime::UNIX_EPOCH);
            for file in std::fs::read_dir(visual.path()).into_iter().flatten().flatten() {
                if let Ok(meta) = file.metadata() {
                    size += meta.len();
                    newest = newest.max(meta.modified().unwrap_or(newest));
                }
            }
            folders.push((newest, size, visual.path()));
        }
    }
    let mut total: u64 = folders.iter().map(|(_, size, _)| size).sum();
    folders.sort();
    for (_, size, path) in folders {
        if total <= budget {
            break;
        }
        if std::fs::remove_dir_all(&path).is_ok() {
            total -= size;
        }
    }
}
/// Light and dark pictures, drawn in the background as a visual is published, so its first paint is the picture.
fn prerender(root: std::path::PathBuf, thread_id: ThreadId, visual_id: uuid::Uuid, source: String) {
    let mut themes: Vec<(serde_json::Value, u32)> =
        recent_themes().lock().map(|themes| themes.values().cloned().collect()).unwrap_or_default();
    for appearance in ["dark", "light"] {
        if !themes.iter().any(|(theme, _)| theme.get("appearance").and_then(serde_json::Value::as_str) == Some(appearance)) {
            themes.push((default_theme(appearance), DEFAULT_SNAPSHOT_WIDTH));
        }
    }
    tokio::spawn(async move {
        for (theme, width) in themes {
            if let Err(error) = render_cached(&root, thread_id, visual_id, &source, width, &theme, None).await {
                tracing::debug!(%error, "visual picture pre-render skipped");
                return;
            }
        }
    });
}
/// `GET /threads/{thread}/visuals/{visual}/snapshot/{key}.png` (or `{key}-fade.png`).
pub(crate) async fn snapshot_file(root: &std::path::Path, thread_id: ThreadId, visual_id: uuid::Uuid, file: &str) -> Option<Vec<u8>> {
    let name = file.strip_suffix(".png")?;
    let key = name.strip_suffix("-fade").unwrap_or(name);
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return None;
    }
    tokio::fs::read(snapshot_dir(root, thread_id, visual_id).join(file)).await.ok()
}

// ---- answers ----

pub(crate) const DEFAULT_ANSWER_SECONDS: u64 = 900;
const MIN_ANSWER_SECONDS: u64 = 30;
const MAX_ANSWER_SECONDS: u64 = 3600;
pub(crate) fn answer_wait(timeout_seconds: Option<u64>) -> Duration {
    Duration::from_secs(timeout_seconds.map_or(DEFAULT_ANSWER_SECONDS, |seconds| seconds.clamp(MIN_ANSWER_SECONDS, MAX_ANSWER_SECONDS)))
}
/// A publish that waits for the reader runs for the wait plus slack; any other publish fits the long tool budget.
pub(crate) fn call_budget(name: &str, arguments: &serde_json::Value) -> Option<Duration> {
    let tool = name == "koko_html_publish" || name.rsplit_once("__").is_some_and(|(_, tool)| tool == "koko_html_publish");
    (tool && arguments.get("await_answer").and_then(serde_json::Value::as_bool) == Some(true))
        .then(|| answer_wait(arguments.get("timeout_seconds").and_then(serde_json::Value::as_u64)) + Duration::from_secs(30))
}
/// The agent's `answer_schema`, checked before the visual is published.
pub(crate) fn answer_ask(params: &HtmlPublishParams) -> Result<Option<VisualAsk>> {
    if params.await_answer != Some(true) {
        ensure!(params.answer_schema.is_none(), "answer_schema needs await_answer: true.");
        return Ok(None);
    }
    if let Some(schema) = &params.answer_schema {
        ensure!(schema.is_object(), "answer_schema must be a JSON Schema object.");
        ensure!(schema.to_string().len() <= 16 * 1024, "answer_schema is larger than 16 KiB.");
    }
    Ok(Some(VisualAsk { schema: params.answer_schema.clone() }))
}
pub(crate) fn read(store: &koko_store::Store, params: HtmlReadParams) -> Result<HtmlReadResult> {
    if let Some(max_bytes) = params.max_bytes {
        ensure!((1..=1024 * 1024).contains(&max_bytes), "Use a source preview limit of 1–1,048,576 bytes.");
    }
    let mut html =
        store.visual_read(params.thread_id, params.visual_id)?.ok_or_else(|| anyhow!("This visual no longer exists in this thread."))?;
    let truncated = params.max_bytes.is_some_and(|max| html.len() > max as usize);
    if truncated {
        let mut end = params.max_bytes.unwrap() as usize;
        while !html.is_char_boundary(end) {
            end -= 1;
        }
        html.truncate(end);
    }
    Ok(HtmlReadResult { html, truncated })
}
pub(crate) fn issue(store: &koko_store::Store, params: HtmlReadParams) -> Result<ArtifactPreviewResult> {
    // A source-preview budget never changes the actual interactive document.
    let html = read(store, HtmlReadParams { max_bytes: None, ..params.clone() })?.html;
    issue_document(params.thread_id, html, POLICY.to_owned())
}
/// A one-use, 30 s frame ticket for `html`, served with `policy`.
pub(crate) fn issue_document(thread_id: ThreadId, html: String, policy: String) -> Result<ArtifactPreviewResult> {
    let mut entries = tickets().lock().map_err(|_| anyhow!("The visual cannot open. Try again."))?;
    entries.retain(|_, entry| entry.created.elapsed() < TTL);
    ensure!(
        entries.len() < 32 && entries.values().map(|entry| entry.html.len()).sum::<usize>() + html.len() <= MAX_TICKET_BYTES,
        "Too many visuals are opening. Wait a moment and retry."
    );
    let ticket = uuid::Uuid::new_v4().to_string();
    entries.insert(ticket.clone(), Ticket { created: Instant::now(), thread: thread_id, html, policy });
    let expires = ticket.clone();
    tokio::spawn(async move {
        tokio::time::sleep(TTL).await;
        if let Ok(mut entries) = tickets().lock() {
            entries.remove(&expires);
        }
    });
    Ok(ArtifactPreviewResult { ticket })
}
pub(crate) fn revoke(params: HtmlRevokeParams) {
    if let Ok(mut entries) = tickets().lock()
        && entries.get(&params.ticket).is_some_and(|entry| entry.thread == params.thread_id)
    {
        entries.remove(&params.ticket);
    }
}
pub(crate) async fn serve(Path(ticket): Path<String>) -> Response<Body> {
    let source = tickets().lock().ok().and_then(|mut entries| entries.remove(&ticket)).filter(|entry| entry.created.elapsed() < TTL);
    match source {
        Some(entry) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, entry.policy.as_str())
            .header(header::CACHE_CONTROL, "no-store")
            .header("referrer-policy", "no-referrer")
            .header("x-content-type-options", "nosniff")
            .header("cross-origin-resource-policy", "cross-origin")
            .body(Body::from(entry.html.clone()))
            .unwrap(),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::from("This visual expired. Reopen it from Koko."))
            .unwrap(),
    }
}
pub(crate) async fn preview(paths: &crate::config::Paths, params: HtmlPreviewParams) -> Result<HtmlPreviewResult> {
    let width = params.width.unwrap_or(728);
    ensure!((240..=1600).contains(&width), "Use a preview width of 240–1600 CSS pixels.");
    let appearance = params.appearance.as_deref().unwrap_or("dark");
    ensure!(matches!(appearance, "dark" | "light"), "Preview in dark or light appearance.");
    let (html, missing_images) = prepare::prepare(&params.html, true).await?;
    let mut result = preview::capture(&paths.root, html, width, appearance).await?;
    result.missing_images = missing_images;
    Ok(result)
}

/// Only transient tool transport carries screenshot bytes. Provider tools can
/// echo them in completions: strip these known image fields before persistence.
pub(crate) fn is_preview_tool(name: &str) -> bool {
    name == "koko_html_preview"
        || ["mcp__koko__", "mcp_koko_", "koko.", "koko/"].iter().any(|prefix| name.strip_prefix(prefix) == Some("koko_html_preview"))
}
/// Store one bounded thumbnail outside the event, even when the provider
/// serializes the whole preview as JSON inside a text block.
pub(crate) fn preview_output(mut value: serde_json::Value, media: Option<&koko_store::MediaDir>) -> serde_json::Value {
    use base64::Engine as _;
    use serde_json::{Value, json};
    fn thumbnail(data: &str, dir: &koko_store::MediaDir) -> Option<Value> {
        if data.len() > 1800 * 1024 {
            return None;
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).ok()?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return None;
        }
        let png = crate::thumbnail::make(&bytes).ok()?;
        let hash = dir.write(&png).ok()?;
        let media = MediaRef { hash, mime: "image/png".into(), size: png.len() as u64, encoding: MediaEncoding::Base64 };
        Some(json!({"type":"image", "mimeType":"image/png", "data":{(MEDIA_REF_KEY):media}}))
    }
    fn strip(value: &mut Value, capture: &mut Option<String>, budget: &mut usize, depth: usize) {
        if *budget == 0 || depth > 32 {
            *value = Value::Null;
            return;
        }
        *budget -= 1;
        match value {
            serde_json::Value::Object(object) => {
                let mut image = None;
                if object.get("type").and_then(Value::as_str) == Some("image") {
                    image = object.remove("data").or_else(|| object.get_mut("source")?.as_object_mut()?.remove("data"));
                } else if object.contains_key("content_height") || object.contains_key("contentHeight") {
                    image = object.remove("screenshot");
                }
                if let Some(Value::String(data)) = image {
                    capture.get_or_insert(data);
                    object.insert("omitted".into(), true.into());
                }
                for (key, child) in object {
                    if key != "arguments" {
                        strip(child, capture, budget, depth + 1);
                    }
                }
            }
            serde_json::Value::Array(children) => {
                for child in children {
                    strip(child, capture, budget, depth + 1);
                }
            }
            Value::String(text)
                if text.contains("_koko_content")
                    || text.contains("image/png")
                    || text.contains("screenshot")
                    || text.len() > 256 * 1024 =>
            {
                // Some harnesses serialize MCP content again as one JSON string.
                if let Ok(mut nested @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(text) {
                    strip(&mut nested, capture, budget, depth + 1);
                    *text = nested.to_string();
                } else if text.len() > 256 * 1024 {
                    *text = "Preview image omitted from the saved tool log; screenshot was delivered to the agent.".into();
                }
            }
            _ => {}
        }
    }
    let mut capture = None;
    strip(&mut value, &mut capture, &mut 4096, 0);
    if let Some(image) = capture.and_then(|data| thumbnail(&data, media?)) {
        match &mut value {
            Value::Object(object) => {
                object.insert("previewImage".into(), image);
            }
            _ => value = json!({"result":value, "previewImage":image}),
        }
    }
    value
}
#[cfg(test)]
mod tests {
    use super::*;
    fn scratch_paths(root: std::path::PathBuf) -> crate::config::Paths {
        crate::config::Paths {
            db: root.join("state.sqlite"),
            token_file: root.join("daemon.token"),
            port_file: root.join("daemon.port"),
            worktrees: root.join("worktrees"),
            assets: root.join("assets"),
            exports: root.join("exports"),
            settings: root.join("settings.json"),
            root,
        }
    }
    fn scratch_thread(store: &koko_store::Store) -> Thread {
        let now = chrono::Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: uuid::Uuid::now_v7(),
            name: "Visual publish fixture".into(),
            path: "/scratch/visual-publish".into(),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::now_v7(), "project_id": project.id, "title": "Publish",
            "provider": ProviderInstance::default_for(ProviderKind::Codex), "permission_mode": "supervised",
            "status": "idle", "cwd": project.path, "pinned": false, "created_at": now, "updated_at": now, "last_seq": 0,
        }))
        .unwrap();
        store.thread_upsert(&thread).unwrap();
        thread
    }
    #[tokio::test]
    async fn publish_without_an_installed_browser_omits_heights() {
        let store = koko_store::Store::open_in_memory().unwrap();
        let thread = scratch_thread(&store);
        let root = std::env::temp_dir().join(format!("koko-visual-publish-{}", uuid::Uuid::now_v7()));
        let started = Instant::now();
        let (events, _) = crate::bounded_broadcast::channel(8, 1024 * 1024);
        let event =
            publish(&store, &events, &scratch_paths(root.clone()), thread.id, uuid::Uuid::now_v7(), "<p>Hello</p>", "Hello", 300, None)
                .await
                .unwrap();
        let EventPayload::HtmlPublished { visual } = event.payload else { panic!("expected a published visual") };
        assert!(visual.heights.is_empty());
        assert!(started.elapsed() < Duration::from_secs(2), "A missing browser never delays publishing");
        let json = serde_json::to_value(&visual).unwrap();
        assert!(json.get("heights").is_none(), "Empty heights stay off the wire");
        let paths = scratch_paths(root.clone());
        let auto = publish(&store, &events, &paths, thread.id, uuid::Uuid::now_v7(), "<p>Hi</p>", "Hi", 0, None).await.unwrap();
        let EventPayload::HtmlPublished { visual } = auto.payload else { panic!("expected a published visual") };
        assert_eq!(visual.height, DEFAULT_HEIGHT, "no height and no measurement: the default first paint");
        let tall = publish(&store, &events, &paths, thread.id, uuid::Uuid::now_v7(), "<p>Hi</p>", "Hi", 12_000, None).await.unwrap();
        let EventPayload::HtmlPublished { visual } = tall.payload else { panic!("expected a published visual") };
        assert_eq!(visual.height, 12_000);
        let refused =
            publish(&store, &events, &paths, thread.id, uuid::Uuid::now_v7(), "<style>body{height:100vh}</style>", "Hi", 0, None).await;
        assert!(refused.unwrap_err().to_string().contains("viewport height units"));
        assert!(publish(&store, &events, &paths, thread.id, uuid::Uuid::now_v7(), "<p>Hi</p>", "Hi", 20_001, None).await.is_err());
        let _ = std::fs::remove_dir_all(root);
    }
    /// Needs the preview browser (`koko html preview` installs it) under `KOKO_VISUAL_LIVE_ROOT`.
    #[tokio::test]
    #[ignore]
    async fn measure_follows_the_frame_width() {
        let root = std::path::PathBuf::from(
            std::env::var("KOKO_VISUAL_LIVE_ROOT").expect("set KOKO_VISUAL_LIVE_ROOT to a data dir with the preview browser"),
        );
        let html = "<style>body{margin:0}.a{height:100px}@media(min-width:600px){.a{height:300px}}</style><div class=a></div>";
        let heights = preview::measure(&root, html, &MEASURE_WIDTHS, &measure_fragment()).await.unwrap();
        assert_eq!(heights.len(), MEASURE_WIDTHS.len());
        let narrow = heights.iter().find(|h| h.width == 375).unwrap().height;
        let wide = heights.iter().find(|h| h.width == 736).unwrap().height;
        assert!(wide > narrow, "{heights:?}");
    }
    #[tokio::test]
    async fn source_previews_bound_unicode_bytes_without_truncating_exports_or_frames() {
        let store = koko_store::Store::open_in_memory().unwrap();
        let now = chrono::Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: uuid::Uuid::now_v7(),
            name: "Visual read fixture".into(),
            path: "/scratch/visual-read".into(),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::now_v7(), "project_id": project.id, "title": "Source preview",
            "provider": ProviderInstance::default_for(ProviderKind::Codex), "permission_mode": "supervised",
            "status": "idle", "cwd": project.path, "pinned": false, "created_at": now, "updated_at": now, "last_seq": 0,
        }))
        .unwrap();
        store.thread_upsert(&thread).unwrap();
        let visual = HtmlVisual { id: uuid::Uuid::now_v7(), title: "Large embedded image".into(), height: 400, heights: vec![], ask: None };
        let html = format!("{}🧭<img src=\"data:image/png;base64,{}\">", "x".repeat(255_999), "A".repeat(1024 * 1024));
        store.visual_publish(thread.id, uuid::Uuid::now_v7(), &visual, &html).unwrap();
        let head = store.events_head_seq().unwrap();
        let legacy: HtmlReadParams = serde_json::from_value(serde_json::json!({"thread_id": thread.id, "visual_id": visual.id})).unwrap();
        assert!(legacy.max_bytes.is_none());
        let preview = read(&store, HtmlReadParams { max_bytes: Some(256_000), ..legacy.clone() }).unwrap();
        assert!(preview.truncated);
        assert_eq!(preview.html.len(), 255_999);
        assert!(html.starts_with(&preview.html));
        assert!(serde_json::to_vec(&preview).unwrap().len() < 256_100, "Embedded-image bytes do not cross the preview wire boundary");
        let exact_unicode = read(&store, HtmlReadParams { max_bytes: Some(256_003), ..legacy.clone() }).unwrap();
        assert!(exact_unicode.html.ends_with('🧭'));
        assert_eq!(exact_unicode.html.len(), 256_003);
        assert_eq!(read(&store, legacy.clone()).unwrap().html, html, "Full export retains complete prepared source");
        assert!(!read(&store, legacy.clone()).unwrap().truncated);
        for max in [0, 1024 * 1024 + 1] {
            assert!(read(&store, HtmlReadParams { max_bytes: Some(max), ..legacy.clone() }).is_err());
        }
        let frame = issue(&store, HtmlReadParams { max_bytes: Some(1), ..legacy }).unwrap();
        assert_eq!(tickets().lock().unwrap().get(&frame.ticket).unwrap().html, html, "Interactive frames always receive the full document");
        revoke(HtmlRevokeParams { thread_id: thread.id, ticket: frame.ticket });
        assert_eq!(store.events_head_seq().unwrap(), head, "Preview and export reads never append transcript events");
    }
    #[tokio::test]
    async fn frames_are_one_use_opaque_and_revoke_is_thread_scoped() {
        let thread = uuid::Uuid::new_v4();
        let ticket = uuid::Uuid::new_v4().to_string();
        tickets().lock().unwrap().insert(
            ticket.clone(),
            Ticket { created: Instant::now(), thread, html: "<button>Interactive</button>".into(), policy: POLICY.into() },
        );
        revoke(HtmlRevokeParams { thread_id: uuid::Uuid::new_v4(), ticket: ticket.clone() });
        let response = serve(Path(ticket.clone())).await;
        assert_eq!(response.status(), StatusCode::OK);
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        assert!(policy.contains("sandbox allow-scripts"));
        assert!(!policy.contains("allow-same-origin"));
        assert!(policy.contains("connect-src https:"));
        assert!(policy.contains("frame-ancestors tauri://localhost http://tauri.localhost http://localhost:1420 'self'"));
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(response.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        let missing = serve(Path(ticket)).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(missing.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(missing.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(missing.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        // Expired frame tickets beyond TTL do not serve HTML.
        let expired_ticket = uuid::Uuid::new_v4().to_string();
        tickets().lock().unwrap().insert(
            expired_ticket.clone(),
            Ticket { created: Instant::now() - (TTL + Duration::from_secs(1)), thread, html: "<p>stale</p>".into(), policy: POLICY.into() },
        );
        assert_eq!(serve(Path(expired_ticket)).await.status(), StatusCode::NOT_FOUND);
    }
    #[test]
    fn picture_keys_follow_width_theme_and_answer() {
        let dark = default_theme("dark");
        let key = snapshot_key(736, &dark, None);
        assert_eq!(key.len(), 32);
        assert_eq!(key, snapshot_key(736, &dark, None), "the same picture keeps its key");
        assert_ne!(key, snapshot_key(600, &dark, None));
        assert_ne!(key, snapshot_key(736, &default_theme("light"), None));
        assert_ne!(key, snapshot_key(736, &dark, Some(&serde_json::json!({"state":"answered","answer":{"layout":"B"}}))));
        assert!(theme_appearance(&serde_json::json!({"appearance":"sepia","variables":{}})).is_err());
        assert!(theme_appearance(&serde_json::json!({"appearance":"dark"})).is_err());
    }
    #[tokio::test]
    async fn picture_files_are_named_by_key_only() {
        let root = std::env::temp_dir().join(format!("koko-visual-snapshot-{}", uuid::Uuid::now_v7()));
        let (thread, visual) = (uuid::Uuid::now_v7(), uuid::Uuid::now_v7());
        let dir = snapshot_dir(&root, thread, visual);
        std::fs::create_dir_all(&dir).unwrap();
        let key = "0123456789abcdef0123456789abcdef";
        std::fs::write(dir.join(format!("{key}.png")), b"png").unwrap();
        std::fs::write(dir.join(format!("{key}-fade.png")), b"fade").unwrap();
        assert_eq!(snapshot_file(&root, thread, visual, &format!("{key}.png")).await.as_deref(), Some(&b"png"[..]));
        assert_eq!(snapshot_file(&root, thread, visual, &format!("{key}-fade.png")).await.as_deref(), Some(&b"fade"[..]));
        for bad in [format!("{key}.json"), "../x.png".into(), format!("{}.png", key.to_uppercase()), "abc.png".into()] {
            assert!(snapshot_file(&root, thread, visual, &bad).await.is_none(), "{bad}");
        }
        assert!(snapshot_file(&root, uuid::Uuid::now_v7(), visual, &format!("{key}.png")).await.is_none(), "pictures are per thread");
        prune_snapshots(&snapshot_root(&root), 0);
        assert!(!dir.exists(), "pruning to zero removes every picture");
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn waiting_publishes_get_the_answer_wait_and_a_checked_schema() {
        let waits = serde_json::json!({"await_answer": true, "timeout_seconds": 120});
        assert_eq!(call_budget("koko_html_publish", &waits), Some(Duration::from_secs(150)));
        assert_eq!(call_budget("mcp__koko__koko_html_publish", &serde_json::json!({"await_answer": true})), Some(Duration::from_secs(930)));
        assert_eq!(call_budget("koko_html_publish", &serde_json::json!({})), None);
        assert_eq!(answer_wait(Some(5)), Duration::from_secs(30));
        assert_eq!(answer_wait(Some(99_999)), Duration::from_secs(3600));
        let params = |await_answer: Option<bool>, schema: Option<serde_json::Value>| HtmlPublishParams {
            thread_id: uuid::Uuid::now_v7(),
            html: "<p>x</p>".into(),
            title: "Pick".into(),
            height: 300,
            await_answer,
            answer_schema: schema,
            timeout_seconds: None,
        };
        assert_eq!(answer_ask(&params(None, None)).unwrap(), None);
        assert!(answer_ask(&params(None, Some(serde_json::json!({"type":"string"})))).is_err(), "a schema needs await_answer");
        assert!(answer_ask(&params(Some(true), Some(serde_json::json!("string")))).is_err());
        let ask = answer_ask(&params(Some(true), Some(serde_json::json!({"enum":["A","B"]})))).unwrap().unwrap();
        assert_eq!(ask.schema, Some(serde_json::json!({"enum":["A","B"]})));
    }
    /// Needs the preview browser under `KOKO_VISUAL_LIVE_ROOT`.
    #[tokio::test]
    #[ignore]
    async fn pictures_are_transparent_full_height_with_controls() {
        let root = std::path::PathBuf::from(std::env::var("KOKO_VISUAL_LIVE_ROOT").expect("set KOKO_VISUAL_LIVE_ROOT"));
        let html = "<style>body{margin:0}.t{height:900px}</style><button style='width:80px;height:30px;border-radius:8px'>Raw</button><div class=t></div>";
        let (source, _) = prepare::prepare(html, false).await.unwrap();
        let fragment = format!("#koko-theme={}", encode(&default_theme("dark")));
        let shot = preview::snapshot(&root, source, 736, "dark", &fragment, PICTURE_MAX_HEIGHT).await.unwrap();
        assert!(shot.height >= 930, "the whole page, not a clamped top: {}", shot.height);
        assert_eq!(shot.scale, 2);
        let button = shot.controls.iter().find(|c| c.role == "button").expect("the button is in the hit map");
        assert_eq!((button.w, button.h, button.r), (80.0, 30.0, 8.0));
        assert_eq!(&shot.png[1..4], b"PNG");
        let tall = "<div style='height:9000px'></div>";
        let (source, _) = prepare::prepare(tall, false).await.unwrap();
        let tall = preview::snapshot(&root, source, 736, "dark", &fragment, PICTURE_MAX_HEIGHT).await.unwrap();
        assert_eq!((tall.height, tall.scale), (PICTURE_MAX_HEIGHT, 1), "a very tall page shows its top at scale 1");
    }
    #[test]
    fn viewport_height_units_are_refused_in_styles_and_scripts_only() {
        for page in [
            "<style>main{min-height:100vh}</style><main>x</main>",
            "<div style=\"height: calc(100dvh - 20px)\">x</div>",
            "<div style='height:50svh'>x</div>",
            "<script>el.style.height = '.5lvh'</script>",
            "<STYLE>.a{height:100VH}</STYLE>",
            // A declaration after a comment, a slash value, or a comment
            // opener hidden in a string is still a declaration.
            "<style>/* was 100vh */ .a{height:100vh}</style>",
            "<style>.a{background:url(img/a.png);height:100vh}</style>",
            "<style>.a{font:16px/1.5 sans-serif;height:50dvh}</style>",
            "<style>.a{content:\"/*\";height:100vh}</style>",
            "<style>/* unterminated .a{height:100vh}</style>",
            "<style>.a{height:100\\76h}</style>",
            "<div style=\"/* 100vh */ height:100vh\">x</div>",
            "<div style=\"height:100&#118;h\">x</div>",
            // Scripts that apply a viewport height, however the string is
            // built, are refused.
            "<script>el.style.setProperty('height', '100vh')</script>",
            "<script>el.style.height = '100' + 'vh'</script>",
            "<script>const css = `.a{height:100vh}`; apply(css)</script>",
            "<script>const o = {height: '100vh'}; Object.assign(el.style, o)</script>",
            "<script>const css = 'font:16px/100vh'; apply(css)</script>",
        ] {
            let error = viewport_units(page).expect_err(page).to_string();
            assert!(error.starts_with("Remove viewport height units"), "{error}");
        }
        // The refusal after a comment points at the declaration, not the
        // comment's own mention.
        let error = viewport_units("<style>/* was 100vh before */ .a{height:100vh}</style>").unwrap_err().to_string();
        assert!(error.contains("height:100vh"), "{error}");
        for page in [
            "<p>Never size a frame with 100vh.</p>",
            "<style>.a{width:100vw;height:320px}.vh{color:red}</style>",
            "<script>const vh = innerHeight; const svh2 = 1</script>",
            "<div style='height:320px'>100vh in prose</div>",
            // Units in comments, strings and resource names size nothing.
            "<style>/* was 100vh before */ .a{height:320px}</style>",
            "<style>.a{content:\"100vh\";height:320px}</style>",
            "<style>.a{background:url(img/100vh.png);height:320px}</style>",
            "<style>.a{height:320px}/* 100vh */</style>",
            "<div style=\"/* 100vh */ height:320px\">x</div>",
            "<p>style=\"100vh\" mentioned in prose</p>",
            "<script>const label = \"100vh\"; el.textContent = label</script>",
            "<script>// 100vh\nel.style.height = '320px'</script>",
            "<script>/* 100vh */ const s = '50dvh'</script>",
            "<script>const re = /100vh/; el.style.height = '320px'</script>",
            "<script>const u = \"https://x/100vh\"; el.style.height = '320px'</script>",
            "<script>const css = 'background:url(http://x/100vh.png)'; apply(css)</script>",
        ] {
            assert!(viewport_units(page).is_ok(), "{page}");
        }
    }
    #[test]
    fn codex_preview_keeps_a_thumbnail_reference_even_for_small_images() {
        use base64::Engine as _;
        let dir = std::env::temp_dir().join(format!("koko-preview-{}", uuid::Uuid::now_v7()));
        let media = koko_store::MediaDir::new(&dir);
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(4, 2).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(bytes.into_inner());
        let result =
            serde_json::json!({"_koko_content":[{"type":"image","mimeType":"image/png","data":data},{"type":"text","text":"checked"}]});
        let value = serde_json::json!({"contentItems":[{"type":"inputText","text":result.to_string()}]});
        let saved = preview_output(value, Some(&media));
        assert!(!saved.to_string().contains(&data));
        assert!(saved.to_string().contains("checked"));
        let reference: MediaRef = serde_json::from_value(saved["previewImage"]["data"][MEDIA_REF_KEY].clone()).unwrap();
        assert!(media.read(&reference).unwrap().starts_with(b"\x89PNG"));
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn screenshot_bytes_do_not_enter_event_logs() {
        let value = serde_json::json!({"_koko_content":[{"type":"image","mimeType":"image/png","data":"huge bytes"},{"type":"text","text":"checked"}]});
        let clean = preview_output(value, None);
        assert!(!clean.to_string().contains("huge bytes"));
        assert!(clean.to_string().contains("checked"));
    }
    #[test]
    fn only_native_preview_outputs_lose_transient_images() {
        let image = serde_json::json!({"content":[{"type":"image","mimeType":"image/png","data":"image bytes"}]});
        for name in ["koko_computer_screenshot", "mcp__plugin__imagegen", "Image", "custom_koko_html_preview"] {
            assert!(!is_preview_tool(name));
        }
        for name in [
            "koko_html_preview",
            "mcp__koko__koko_html_preview",
            "mcp_koko_koko_html_preview",
            "koko.koko_html_preview",
            "koko/koko_html_preview",
        ] {
            assert!(is_preview_tool(name));
            assert!(!preview_output(image.clone(), None).to_string().contains("image bytes"));
        }
    }
}
