//! Reject a frame whose strings carry invalid Unicode before it is dispatched.
//!
//! A JavaScript client string can hold a lone UTF-16 surrogate (a bad paste, a
//! title truncated by code units, restored history). `JSON.stringify` writes it
//! as a `\ud800`-style escape, and every Rust string type downstream refuses
//! that escape, so the frame used to die as a parse error answered to id 0:
//! the request that sent it waited for its own id until it timed out, and no
//! error ever named the cause. Scanning the serialized frame here answers the
//! actual request at once, before any turn is dispatched or provider request
//! is written, with the field category and the character offset inside the
//! offending string. The error carries no message content and no dynamic
//! field names, and nothing is silently rewritten.
//!
//! Only the serialized text can carry a lone surrogate: a literal one is not
//! valid UTF-8, and every parsed `String`/`Value` in the daemon and drivers
//! is valid by construction. That is why the check lives on the two inbound
//! frame boundaries (client WebSocket and peer link) rather than at driver
//! dispatch, where the payload is already a parsed value.

use koko_protocol::{RpcError, RpcId, codes};

/// Methods that dispatch a turn to a provider; a bad string in one of these
/// is reported as a message parameter rather than a generic request one.
const TURN_METHODS: &[&str] = &[
    "threads.create",
    "threads.send",
    "threads.steer",
    "subagents.send",
    "subagents.send_to_parent",
    "tasks.items.send",
    "tasks.items.send_batch",
    "peer.thread.send",
];

/// One unpaired surrogate escape found in a frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidUnicode {
    /// What kind of field held it: `message parameter`, `request parameter`,
    /// or `field name`. Never the field's own name, which is client content.
    pub category: &'static str,
    /// Character offset of the escape inside its string, counting a paired
    /// astral escape and a literal astral character as one character each.
    pub char_offset: usize,
}

impl InvalidUnicode {
    fn error(&self) -> RpcError {
        RpcError::new(
            codes::INVALID_PARAMS,
            format!(
                "invalid Unicode in {} at character offset {}: unpaired surrogate escape; the request was not sent",
                self.category, self.char_offset
            ),
        )
        .ensure_problem()
    }
}

/// The rejection for a frame carrying invalid Unicode: the request id to
/// answer (when one can be read) and the error to answer with. `None` when
/// the frame's strings are all valid Unicode.
pub fn reject(text: &str) -> Option<(Option<RpcId>, RpcError)> {
    let invalid = check(text)?;
    Some((frame_field(text).0, invalid.error()))
}

/// Scan a serialized JSON frame for an unpaired `\uD800`..=`\uDFFF` escape
/// inside a string, at any nesting depth. Paired astral escapes, literal
/// astral characters, and literal backslash text (`\\ud800` in the JSON,
/// which is the six characters `\ud800` as content) are all valid.
pub fn check(text: &str) -> Option<InvalidUnicode> {
    // A lone surrogate can only arrive as a `\u` escape, so frames without
    // one (the overwhelming majority, including large base64 payloads) cost
    // one substring search and no structural scan.
    if !text.contains("\\u") {
        return None;
    }
    let bytes = text.as_bytes();
    // Structural context, only enough to tell an object key from a value.
    #[derive(Clone, Copy, PartialEq)]
    enum Ctx {
        Object { expect_key: bool },
        Array,
    }
    let mut stack: Vec<Ctx> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                stack.push(Ctx::Object { expect_key: true });
                i += 1;
            }
            b'[' => {
                stack.push(Ctx::Array);
                i += 1;
            }
            b'}' | b']' => {
                stack.pop();
                i += 1;
            }
            b',' => {
                if let Some(Ctx::Object { expect_key }) = stack.last_mut() {
                    *expect_key = true;
                }
                i += 1;
            }
            b':' => {
                if let Some(Ctx::Object { expect_key }) = stack.last_mut() {
                    *expect_key = false;
                }
                i += 1;
            }
            b'"' => {
                let in_key = matches!(stack.last(), Some(Ctx::Object { expect_key: true }));
                match scan_string(text, i) {
                    (end, None) => i = end,
                    (_, Some(char_offset)) => {
                        let category = if in_key {
                            "field name"
                        } else if frame_field(text).1.as_deref().is_some_and(|method| TURN_METHODS.contains(&method)) {
                            "message parameter"
                        } else {
                            "request parameter"
                        };
                        return Some(InvalidUnicode { category, char_offset });
                    }
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// Scan the JSON string starting at `start` (a quote): the index just past
/// the closing quote, and the character offset of the first unpaired
/// surrogate escape inside it, if any. The scan always reaches the closing
/// quote, so a caller skipping a value that contains the bad escape still
/// lands after it. A malformed escape that is not a surrogate problem ends
/// the scan at the frame end with no offset: the JSON parser owns that
/// error, and this check must not invent a different one.
fn scan_string(text: &str, start: usize) -> (usize, Option<usize>) {
    let bytes = text.as_bytes();
    let mut i = start + 1;
    let mut chars = 0usize;
    let mut unpaired = None;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return (i + 1, unpaired),
            b'\\' => {
                let Some(&esc) = bytes.get(i + 1) else { return (bytes.len(), unpaired) };
                if esc != b'u' {
                    // Any other escape (`\\`, `\"`, `\n`, ...) is one
                    // character of content; `\\ud800` never reaches the
                    // surrogate check because its first escape is `\\`.
                    i += 2;
                    chars += 1;
                    continue;
                }
                let Some(unit) = hex4(bytes, i + 2) else { return (bytes.len(), unpaired) };
                if (0xD800..0xDC00).contains(&unit) {
                    // A leading surrogate is valid only as half of a pair.
                    let paired = bytes.get(i + 6) == Some(&b'\\')
                        && bytes.get(i + 7) == Some(&b'u')
                        && hex4(bytes, i + 8).is_some_and(|low| (0xDC00..0xE000).contains(&low));
                    if paired {
                        i += 12;
                    } else {
                        unpaired.get_or_insert(chars);
                        i += 6;
                    }
                } else {
                    if (0xDC00..0xE000).contains(&unit) {
                        unpaired.get_or_insert(chars);
                    }
                    i += 6;
                }
                chars += 1;
            }
            _ => {
                // One literal character, however many bytes it takes.
                let len = text[i..].chars().next().map_or(1, char::len_utf8);
                i += len;
                chars += 1;
            }
        }
    }
    (bytes.len(), unpaired)
}

fn hex4(bytes: &[u8], at: usize) -> Option<u32> {
    let digits = bytes.get(at..at + 4)?;
    let mut value = 0u32;
    for &digit in digits {
        value = value * 16 + (digit as char).to_digit(16)?;
    }
    Some(value)
}

/// The top-level `id` and `method` of a frame, read tolerantly: the frame
/// may be unparseable as JSON precisely because of the escape being
/// rejected, but the answer still has to reach the request that is waiting.
/// Nested `id`/`method` keys inside params are not the frame's own.
fn frame_field(text: &str) -> (Option<RpcId>, Option<String>) {
    let bytes = text.as_bytes();
    let mut i = skip_ws(bytes, 0);
    if bytes.get(i) != Some(&b'{') {
        return (None, None);
    }
    i += 1;
    let (mut id, mut method) = (None, None);
    loop {
        i = skip_ws(bytes, i);
        match bytes.get(i) {
            Some(b'}') | None => break,
            Some(b',') => {
                i += 1;
                continue;
            }
            Some(b'"') => {}
            Some(_) => break,
        }
        let Some((key, after_key)) = decode_string(text, i) else { break };
        i = skip_ws(bytes, after_key);
        if bytes.get(i) != Some(&b':') {
            break;
        }
        i = skip_ws(bytes, i + 1);
        match key.as_str() {
            "id" if id.is_none() => {
                if bytes.get(i) == Some(&b'"') {
                    match decode_string(text, i) {
                        Some((value, end)) => {
                            id = Some(RpcId::String(value));
                            i = end;
                        }
                        None => break,
                    }
                } else {
                    let start = i;
                    while i < bytes.len() && matches!(bytes[i], b'-' | b'0'..=b'9') {
                        i += 1;
                    }
                    id = text[start..i].parse::<i64>().ok().map(RpcId::Number);
                    if id.is_none() {
                        break;
                    }
                }
            }
            "method" if method.is_none() && bytes.get(i) == Some(&b'"') => match decode_string(text, i) {
                Some((value, end)) => {
                    method = Some(value);
                    i = end;
                }
                None => break,
            },
            _ => match skip_value(text, i) {
                Some(end) => i = end,
                None => break,
            },
        }
        if id.is_some() && method.is_some() {
            break;
        }
    }
    (id, method)
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while bytes.get(i).is_some_and(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r')) {
        i += 1;
    }
    i
}

/// Decode the JSON string at `start`, returning its content and the index
/// past the closing quote. Surrogate escapes decode to the replacement
/// character: this only reads envelope fields, and a bad escape there is
/// reported by [`check`], never echoed back.
fn decode_string(text: &str, start: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((out, i + 1)),
            b'\\' => {
                let esc = *bytes.get(i + 1)?;
                if esc == b'u' {
                    let unit = hex4(bytes, i + 2)?;
                    if (0xD800..0xDC00).contains(&unit)
                        && bytes.get(i + 6) == Some(&b'\\')
                        && bytes.get(i + 7) == Some(&b'u')
                        && let Some(low) = hex4(bytes, i + 8)
                        && (0xDC00..0xE000).contains(&low)
                    {
                        let scalar = 0x1_0000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
                        out.push(char::from_u32(scalar).unwrap_or(char::REPLACEMENT_CHARACTER));
                        i += 12;
                    } else {
                        out.push(char::from_u32(unit).unwrap_or(char::REPLACEMENT_CHARACTER));
                        i += 6;
                    }
                } else {
                    out.push(match esc {
                        b'n' => '\n',
                        b't' => '\t',
                        b'r' => '\r',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        other => other as char,
                    });
                    i += 2;
                }
            }
            _ => {
                let ch = text[i..].chars().next()?;
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    None
}

/// Skip one JSON value starting at `start`, string- and nesting-aware.
fn skip_value(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    match bytes.get(start)? {
        b'"' => Some(scan_string(text, start).0),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut i = start;
            while i < bytes.len() {
                match bytes[i] {
                    b'"' => i = scan_string(text, i).0,
                    b'{' | b'[' => {
                        depth += 1;
                        i += 1;
                    }
                    b'}' | b']' => {
                        depth -= 1;
                        i += 1;
                        if depth == 0 {
                            return Some(i);
                        }
                    }
                    _ => i += 1,
                }
            }
            None
        }
        _ => {
            let mut i = start;
            while i < bytes.len() && !matches!(bytes[i], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r') {
                i += 1;
            }
            Some(i)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send_frame(text_json: &str) -> String {
        format!(
            r#"{{"jsonrpc":"2.0","id":7,"method":"threads.send","params":{{"thread_id":"t","message":{{"parts":[{{"type":"text","text":{text_json}}}]}}}}}}"#
        )
    }

    #[test]
    fn a_lone_surrogate_in_a_message_is_rejected_with_category_and_offset() {
        // The shape a JS client sends for "hi \uD800 there".
        let frame = send_frame(r#""hi \ud800 there""#);
        let invalid = check(&frame).expect("lone leading surrogate");
        assert_eq!(invalid.category, "message parameter");
        assert_eq!(invalid.char_offset, 3);
        let (id, error) = reject(&frame).expect("rejected");
        assert_eq!(id, Some(RpcId::Number(7)), "the answer reaches the waiting request, not id 0");
        assert_eq!(error.code, codes::INVALID_PARAMS);
        assert!(error.message.contains("message parameter"), "{}", error.message);
        assert!(error.message.contains("character offset 3"), "{}", error.message);
        assert!(!error.message.contains("hi"), "no message content: {}", error.message);
    }

    #[test]
    fn lone_trailing_and_mispaired_surrogates_are_rejected() {
        for text in [r#""\udc00""#, r#""ab\udfff""#, r#""\ud800A""#, r#""\ud800\ud800\udc00""#, r#""\ud800\n""#] {
            assert!(check(&send_frame(text)).is_some(), "{text}");
        }
        assert_eq!(check(&send_frame(r#""ab\udfff""#)).unwrap().char_offset, 2);
    }

    #[test]
    fn valid_astral_and_literal_escapes_are_unaffected() {
        for text in [
            r#""paired \ud83d\ude00 emoji""#, // 😀 as a surrogate pair escape
            "\"literal 😀 emoji\"",
            r#""literal \\ud800 escape text""#, // content is the six characters \ud800
            r#""escaped quote \" then \\udc00 text""#,
            r#""plain \u00e9 escape""#,
            r#""no escapes at all""#,
        ] {
            assert_eq!(check(&send_frame(text)), None, "{text}");
            // And the frame still parses as the client meant it.
            assert!(serde_json::from_str::<serde_json::Value>(&send_frame(text)).is_ok(), "{text}");
        }
    }

    #[test]
    fn nested_parameters_and_field_names_are_covered_without_echoing_them() {
        // A truncated thread title nested inside a reference part.
        let frame = r#"{"jsonrpc":"2.0","id":"req-1","method":"threads.send","params":{"message":{"parts":[{"type":"thread_reference","title":"weekly \ud83d notes"}]}}}"#;
        let invalid = check(frame).expect("nested title");
        assert_eq!(invalid.category, "message parameter");
        assert_eq!(invalid.char_offset, 7);
        let (id, error) = reject(frame).unwrap();
        assert_eq!(id, Some(RpcId::String("req-1".into())));
        assert!(!error.message.contains("weekly"), "{}", error.message);

        // A dynamic field name is a category, never echoed.
        let frame = r#"{"jsonrpc":"2.0","id":3,"method":"settings.set","params":{"secret-\ud800-key":1}}"#;
        let invalid = check(frame).expect("field name");
        assert_eq!(invalid.category, "field name");
        let (_, error) = reject(frame).unwrap();
        assert!(!error.message.contains("secret"), "{}", error.message);

        // A non-turn method reports a request parameter.
        let frame = r#"{"jsonrpc":"2.0","id":3,"method":"threads.update","params":{"title":"x\udc00"}}"#;
        assert_eq!(check(frame).unwrap().category, "request parameter");
    }

    #[test]
    fn the_envelope_is_read_past_nested_ids_and_any_field_order() {
        // Params first, with a nested id that is not the frame's own.
        let frame =
            r#"{"params":{"id":99,"message":{"parts":[{"type":"text","text":"\ud800"}]}},"method":"threads.send","id":42,"jsonrpc":"2.0"}"#;
        let (id, error) = reject(frame).expect("rejected");
        assert_eq!(id, Some(RpcId::Number(42)));
        assert!(error.message.contains("message parameter"), "{}", error.message);

        // A notification has no id to answer; the rejection still names the cause.
        let frame = r#"{"jsonrpc":"2.0","method":"terminals.input","params":{"data":"\ud800"}}"#;
        let (id, _) = reject(frame).expect("rejected");
        assert_eq!(id, None);
    }

    #[test]
    fn malformed_frames_are_left_to_the_parser() {
        for frame in ["", "not json", r#"{"id":1,"params":{"text":"\ud80"}}"#, r#"{"id":1,"params":{"text":"\uzzzz"}}"#] {
            assert_eq!(check(frame), None, "{frame}");
        }
    }
}
