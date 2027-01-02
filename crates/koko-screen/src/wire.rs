//! What the daemon and its screen helper say to each other: orders as JSON lines on the helper's stdin, answers on its
//! stdout as a JSON head with the picture's bytes behind it. Closing stdin ends the helper.

use std::io::{self, Read};

use koko_protocol::{ScreenDisplay, ScreenInput, ScreenPointer, ScreenQuality};
use serde::{Deserialize, Serialize};

/// Longest head and longest picture one answer may carry.
const MAX_HEAD: usize = 1024 * 1024;
const MAX_BODY: usize = 48 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Order {
    /// Put up the notice and get ready. Always the first order.
    Start {
        /// The device's name, for the notice.
        name: String,
        control: bool,
    },
    /// Answer with the next picture, at once or when something changes.
    Next {
        after: Option<u64>,
        display: Option<u32>,
        width: u32,
        height: u32,
        quality: ScreenQuality,
        /// Answer without a picture after this long.
        wait_ms: u64,
    },
    Input {
        display: Option<u32>,
        events: Vec<ScreenInput>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum News {
    /// The notice is up.
    Ready,
    /// The answer to one `Next`.
    Frame(Frame),
    /// Someone pressed Stop on the notice.
    Stopped,
    /// The helper cannot go on.
    Failed { message: String },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    pub displays: Vec<ScreenDisplay>,
    pub picture: Option<Head>,
    pub pointer: Option<ScreenPointer>,
    pub covered: bool,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Head {
    pub seq: u64,
    pub display: u32,
    pub width: u32,
    pub height: u32,
    pub whole: bool,
    pub tiles: Vec<Part>,
}

/// One tile; its JPEG is the next `bytes` bytes of the body.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Part {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
}

/// One answer's bytes: both lengths, the head, the body.
pub fn pack(news: &News, body: &[u8]) -> io::Result<Vec<u8>> {
    let head = serde_json::to_vec(news)?;
    let mut out = Vec::with_capacity(8 + head.len() + body.len());
    out.extend_from_slice(&u32::try_from(head.len()).map_err(io::Error::other)?.to_le_bytes());
    out.extend_from_slice(&u32::try_from(body.len()).map_err(io::Error::other)?.to_le_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(body);
    Ok(out)
}

/// The lengths of the head and body that follow, from an answer's first eight bytes.
pub fn lengths(start: [u8; 8]) -> io::Result<(usize, usize)> {
    let [a, b, c, d, e, f, g, h] = start;
    let (head, body) = (u32::from_le_bytes([a, b, c, d]) as usize, u32::from_le_bytes([e, f, g, h]) as usize);
    if head > MAX_HEAD || body > MAX_BODY {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "the screen helper's answer is too large"));
    }
    Ok((head, body))
}

/// Read one answer. The daemon reads the same thing asynchronously, with [`lengths`].
pub fn unpack(from: &mut impl Read) -> io::Result<(News, Vec<u8>)> {
    let mut start = [0; 8];
    from.read_exact(&mut start)?;
    let (head, body) = lengths(start)?;
    let (mut head, mut body) = (vec![0; head], vec![0; body]);
    from.read_exact(&mut head)?;
    from.read_exact(&mut body)?;
    Ok((serde_json::from_slice(&head)?, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_reads_back_as_it_was_written() {
        let news = News::Frame(Frame {
            picture: Some(Head {
                seq: 3,
                display: 1,
                width: 10,
                height: 8,
                whole: true,
                tiles: vec![Part { x: 0, y: 0, width: 10, height: 8, bytes: 3 }],
            }),
            ..Frame::default()
        });
        let mut both = pack(&news, b"abc").unwrap();
        both.extend(pack(&News::Stopped, b"").unwrap());
        let mut from = both.as_slice();
        assert_eq!(unpack(&mut from).unwrap(), (news, b"abc".to_vec()));
        assert_eq!(unpack(&mut from).unwrap(), (News::Stopped, Vec::new()));
        assert!(unpack(&mut from).is_err());
        assert!(lengths([0xff; 8]).is_err());
    }
}
