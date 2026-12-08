//! Whether streamed Markdown stops inside code (T3 Code's `acpUnnamedTextEndsInsideCode`): an unclosed
//! fenced block or inline code span, where ending the message at a tool call would break the Markdown.

/// Whether `text` ends inside an unclosed code fence or inline code span. A port of T3 Code's
/// `acpUnnamedTextEndsInsideCode`, line for line: fences open on up to three spaces and three or more
/// backticks or tildes (a backtick fence's info may not hold a backtick) and close on a run of the same
/// character at least as long; inline spans close on a run of as many backticks, and a blank line ends one.
pub(crate) fn ends_inside_code(text: &str) -> bool {
    let mut fence: Option<(char, usize)> = None;
    let mut ticks = 0;
    // JavaScript's `split(/\r?\n/)`.
    for line in text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)) {
        if let Some((fence_char, fence_len)) = fence {
            // `/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/`
            if let Some((marker, len, rest)) = fence_marker(line)
                && marker == fence_char
                && len >= fence_len
                && rest.chars().all(|c| c == ' ' || c == '\t')
            {
                fence = None;
                ticks = 0;
            }
            continue;
        }
        // `/^[ ]{0,3}(`{3,}|~{3,})(.*)$/`: JavaScript's `.` matches no line terminator.
        if let Some((marker, len, info)) = fence_marker(line)
            && !info.contains(['\r', '\u{2028}', '\u{2029}'])
            && (marker == '~' || !info.contains('`'))
        {
            fence = Some((marker, len));
            ticks = 0;
            continue;
        }
        if line.chars().all(js_whitespace) {
            ticks = 0;
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let mut index = 0;
        while index < chars.len() {
            let ch = chars[index];
            if ticks == 0 && ch == '\\' {
                index += 2;
                continue;
            }
            if ch != '`' {
                index += 1;
                continue;
            }
            let mut end = index + 1;
            while end < chars.len() && chars[end] == '`' {
                end += 1;
            }
            let run = end - index;
            if ticks == 0 {
                ticks = run;
            } else if run == ticks {
                ticks = 0;
            }
            index = end;
        }
    }
    fence.is_some() || ticks > 0
}

/// A line's fence marker: up to three spaces, then three or more backticks or tildes. The character,
/// the run's length and the rest of the line.
fn fence_marker(line: &str) -> Option<(char, usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let marker = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let after = rest.trim_start_matches(marker);
    let len = rest.len() - after.len();
    (len >= 3).then_some((marker, len, after))
}

/// What JavaScript's `String.prototype.trim` removes: Rust's whitespace without U+0085, plus U+FEFF.
fn js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

#[cfg(test)]
mod tests {
    use super::ends_inside_code;

    /// Each case with what T3 Code's `acpUnnamedTextEndsInsideCode` answers, run in node.
    #[test]
    fn matches_t3_codes_answers() {
        let cases: &[(&str, bool)] = &[
            ("Permissions (config `umask 027` app `0750` & keyring `0", true),
            ("Use ``git status`` and ``npm test", true),
            ("Look at `foo.", true),
            ("Here is the script:\n```bash\necho 'done.'\n", true),
            ("~~~\nls\n", true),
            ("Let me check `config.json`.", false),
            ("Use \\`escaped\\` ticks.", false),
            ("Here is the script:\n```bash\necho ok\n```\n", false),
            ("````\ncode\n```\n", true),
            ("````\ncode\n````  \n", false),
            ("    ```\nindented four is not a fence", true),
            ("   ```js\nthree spaces open", true),
            ("``` js `x`\nbacktick info is not a fence", true),
            ("~~~ js `x`\ntilde info may hold ticks", true),
            ("~~~\ncode\n```\n", true),
            ("```\ncode\n~~~\n", true),
            ("open `tick\n\nblank line resets", false),
            ("open `tick\nnext line `closes", false),
            ("```\r\nwindows\r\n```\r\n", false),
            ("```\r\nwindows still open\r\n", true),
            ("x\u{2028}```\nnot at line start", true),
            ("```a\rb\nlone CR in info", true),
            ("\u{a0}\nspace", false),
            ("a `b\n\u{a0}\nc", false),
            ("a `b\n\u{feff}\nc", false),
            ("a `b\n\u{85}\nc", true),
            ("\\\\`open after escaped backslash", true),
            ("`\\`", false),
            ("emoji \\😀` tick", true),
            ("``` \t\ncode\n```\t \n", false),
            ("``\n", false),
            ("", false),
        ];
        for (text, inside) in cases {
            assert_eq!(ends_inside_code(text), *inside, "{text:?}");
        }
    }
}
