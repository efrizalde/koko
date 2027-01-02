//! Turning what is on a display into the few JPEG tiles that changed since the viewer's last picture.

use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use fast_image_resize::images::{TypedImage, TypedImageRef};
use fast_image_resize::pixels::U8x4;
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use koko_protocol::{SCREEN_TILE, ScreenQuality};

/// How long a tile keeps still before it is sent again in full detail.
const STILL: Duration = Duration::from_millis(180);
/// What a picture may take to arrive before the next ones get smaller.
const ON_THE_WAY: f64 = 0.1;
/// Below this a picture says more about the connection's delay than about its speed.
const TELLING_BYTES: usize = 24 * 1024;
/// Most threads one picture is encoded on.
const MAX_THREADS: usize = 4;

/// A display's pixels as the system hands them over: blue, green, red and one unused byte each.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Pixels<'a> {
    pub width: u32,
    pub height: u32,
    /// Bytes from one row to the next.
    pub stride: usize,
    pub data: &'a [u8],
}

impl Pixels<'_> {
    fn check(&self) -> Result<()> {
        let row = self.width as usize * 4;
        let needed = (self.height as usize).saturating_sub(1) * self.stride + row;
        anyhow::ensure!(
            self.width > 0 && self.height > 0 && self.stride >= row && self.data.len() >= needed,
            "the picture of the screen is cut off"
        );
        Ok(())
    }
}

/// How a tile is encoded, the best first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Detail {
    quality: u8,
    /// Keep every pixel's color: thin colored text stays sharp.
    full_color: bool,
}

const LEVELS: [Detail; 5] = [
    Detail { quality: 90, full_color: true },
    Detail { quality: 80, full_color: false },
    Detail { quality: 62, full_color: false },
    Detail { quality: 45, full_color: false },
    Detail { quality: 30, full_color: false },
];
/// Where a connection nothing is known about starts.
const FIRST_LEVEL: usize = 1;

/// The size a display is sent at: its own, or smaller to fit the viewer. Never enlarged.
pub(crate) fn sent_size(display: (u32, u32), room: (u32, u32)) -> (u32, u32) {
    let (width, height) = (display.0.max(1), display.1.max(1));
    let (across, down) = (room.0.max(64) as f64 / width as f64, room.1.max(64) as f64 / height as f64);
    let scale = across.min(down).min(1.0);
    let side = |length: u32| ((length as f64 * scale).round() as u32).clamp(1, length);
    (side(width), side(height))
}

/// Watches how long pictures take to arrive and picks the detail that keeps the view responsive.
#[derive(Debug)]
struct Pace {
    level: usize,
    /// Bytes a second.
    speed: Option<f64>,
    /// The connection's own delay: the quickest answer to a small picture.
    delay: f64,
    sent: Vec<(u64, Instant, usize)>,
}

impl Default for Pace {
    fn default() -> Self {
        Self { level: FIRST_LEVEL, speed: None, delay: f64::INFINITY, sent: Vec::new() }
    }
}

impl Pace {
    fn sent(&mut self, seq: u64, bytes: usize, now: Instant) {
        self.sent.push((seq, now, bytes));
        if self.sent.len() > 8 {
            self.sent.remove(0);
        }
    }

    /// The viewer has picture `seq`.
    fn arrived(&mut self, seq: u64, now: Instant) {
        let Some(at) = self.sent.iter().position(|(sent, _, _)| *sent == seq) else { return };
        let (_, began, bytes) = self.sent[at];
        self.sent.drain(..=at);
        let took = now.saturating_duration_since(began).as_secs_f64().max(0.0005);
        if bytes < TELLING_BYTES {
            // Forget an old best slowly: the route may have changed.
            self.delay = (self.delay * 1.05).min(took);
            return;
        }
        let moving = (took - if self.delay.is_finite() { self.delay } else { 0.0 }).max(took * 0.2);
        let speed = bytes as f64 / moving;
        let speed = self.speed.map_or(speed, |known| known * 0.6 + speed * 0.4);
        self.speed = Some(speed);
        let share = bytes as f64 / (speed * ON_THE_WAY);
        if share > 1.3 {
            self.level = (self.level + 1).min(LEVELS.len() - 1);
        } else if share < 0.45 {
            self.level = self.level.saturating_sub(1);
        }
    }

    /// What may be on its way at once.
    fn budget(&self) -> usize {
        self.speed.map_or(256 * 1024, |speed| (speed * ON_THE_WAY) as usize).max(TELLING_BYTES)
    }
}

/// What the viewer has of one tile.
#[derive(Debug, Clone, Copy)]
struct Held {
    detail: Option<Detail>,
    changed: Instant,
}

/// A tile on its way out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Tile {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Picture {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub whole: bool,
    pub tiles: Vec<Tile>,
}

/// One viewer's picture of one display.
#[derive(Default)]
pub(crate) struct Stream {
    seq: u64,
    size: (u32, u32),
    /// What the viewer has, or will once the last picture arrives.
    shown: Vec<u8>,
    /// The display scaled to `size`, reused from picture to picture.
    scaled: Vec<u8>,
    held: Vec<Held>,
    pace: Pace,
    resizer: Resizer,
}

impl Stream {
    pub(crate) fn arrived(&mut self, seq: u64, now: Instant) {
        self.pace.arrived(seq, now);
    }

    pub(crate) fn seq(&self) -> u64 {
        self.seq
    }

    /// Send the whole screen next.
    pub(crate) fn restart(&mut self) {
        self.size = (0, 0);
    }

    fn columns(&self) -> u32 {
        self.size.0.div_ceil(SCREEN_TILE)
    }

    fn place(&self, index: usize) -> (u32, u32, u32, u32) {
        let (column, row) = (index as u32 % self.columns(), index as u32 / self.columns());
        let (x, y) = (column * SCREEN_TILE, row * SCREEN_TILE);
        (x, y, SCREEN_TILE.min(self.size.0 - x), SCREEN_TILE.min(self.size.1 - y))
    }

    /// The display changed: the tiles that differ from what the viewer has. `None` when none does.
    pub(crate) fn changed(
        &mut self,
        pixels: Pixels<'_>,
        room: (u32, u32),
        quality: ScreenQuality,
        now: Instant,
    ) -> Result<Option<Picture>> {
        pixels.check()?;
        let size = sent_size((pixels.width, pixels.height), room);
        let whole = size != self.size;
        self.scale(pixels, size)?;
        if whole {
            self.size = size;
            self.shown.clear();
            self.shown.resize(self.scaled.len(), 0);
            let tiles = self.columns() as usize * size.1.div_ceil(SCREEN_TILE) as usize;
            self.held = vec![Held { detail: None, changed: now }; tiles];
        }
        let detail = match quality {
            ScreenQuality::Auto => LEVELS[self.pace.level],
            ScreenQuality::Sharp => LEVELS[0],
            ScreenQuality::Light => LEVELS[self.pace.level.max(3)],
        };
        let mut wanted = Vec::new();
        for index in 0..self.held.len() {
            if whole || self.differs(index) {
                self.held[index] = Held { detail: Some(detail), changed: now };
                wanted.push((index, detail));
            }
        }
        if wanted.is_empty() {
            return Ok(None);
        }
        std::mem::swap(&mut self.shown, &mut self.scaled);
        let tiles = self.encode(&wanted)?;
        Ok(Some(self.picture(whole, tiles, now)))
    }

    /// Nothing changed for a moment: tiles the viewer has in less than full detail, as many as arrive quickly.
    pub(crate) fn sharper(&mut self, quality: ScreenQuality, now: Instant) -> Result<Option<Picture>> {
        let best = match quality {
            ScreenQuality::Auto | ScreenQuality::Sharp => LEVELS[0],
            ScreenQuality::Light => LEVELS[2],
        };
        let blurred: Vec<usize> = (0..self.held.len())
            .filter(|index| {
                let held = &self.held[*index];
                held.detail.is_some_and(|detail| detail.quality < best.quality) && now.saturating_duration_since(held.changed) >= STILL
            })
            .collect();
        if blurred.is_empty() {
            return Ok(None);
        }
        let budget = self.pace.budget();
        let (mut tiles, mut bytes) = (Vec::new(), 0);
        for some in blurred.chunks(MAX_THREADS * 2) {
            let wanted: Vec<_> = some.iter().map(|index| (*index, best)).collect();
            for tile in self.encode(&wanted)? {
                bytes += tile.jpeg.len();
                tiles.push(tile);
            }
            for index in some {
                self.held[*index].detail = Some(best);
            }
            if bytes >= budget {
                break;
            }
        }
        Ok(Some(self.picture(false, tiles, now)))
    }

    /// Whether [`Stream::sharper`] will have something to send, so the display is worth another look.
    pub(crate) fn unfinished(&self, quality: ScreenQuality) -> bool {
        let best = if quality == ScreenQuality::Light { LEVELS[2] } else { LEVELS[0] };
        self.held.iter().any(|held| held.detail.is_some_and(|detail| detail.quality < best.quality))
    }

    fn picture(&mut self, whole: bool, tiles: Vec<Tile>, now: Instant) -> Picture {
        self.seq += 1;
        self.pace.sent(self.seq, tiles.iter().map(|tile| tile.jpeg.len()).sum(), now);
        Picture { seq: self.seq, width: self.size.0, height: self.size.1, whole, tiles }
    }

    /// Put the display, at `size` and without gaps between rows, in `scaled`.
    fn scale(&mut self, pixels: Pixels<'_>, size: (u32, u32)) -> Result<()> {
        let row = pixels.width as usize * 4;
        self.scaled.resize(size.0 as usize * size.1 as usize * 4, 0);
        if size == (pixels.width, pixels.height) {
            for (to, from) in self.scaled.chunks_exact_mut(row).zip(pixels.data.chunks(pixels.stride)) {
                to.copy_from_slice(&from[..row]);
            }
            return Ok(());
        }
        let packed: Vec<u8>;
        let from = if pixels.stride == row {
            &pixels.data[..row * pixels.height as usize]
        } else {
            packed = pixels.data.chunks(pixels.stride).take(pixels.height as usize).flat_map(|line| &line[..row]).copied().collect();
            &packed
        };
        let from = TypedImageRef::<U8x4>::from_buffer(pixels.width, pixels.height, from).context("read the screen's pixels")?;
        let mut to = TypedImage::<U8x4>::from_buffer(size.0, size.1, &mut self.scaled).context("scale the screen")?;
        let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Bilinear)).use_alpha(false);
        self.resizer.resize_typed(&from, &mut to, &options).context("scale the screen")
    }

    fn differs(&self, index: usize) -> bool {
        let (x, y, width, height) = self.place(index);
        let stride = self.size.0 as usize * 4;
        let (from, bytes) = (x as usize * 4, width as usize * 4);
        (y..y + height).any(|line| {
            let at = line as usize * stride + from;
            self.shown[at..at + bytes] != self.scaled[at..at + bytes]
        })
    }

    /// JPEGs of these tiles of `shown`, in order.
    fn encode(&self, wanted: &[(usize, Detail)]) -> Result<Vec<Tile>> {
        let threads = std::thread::available_parallelism().map_or(1, |count| count.get() / 2).clamp(1, MAX_THREADS).min(wanted.len());
        if threads < 2 || wanted.len() < 4 {
            let mut scratch = Vec::new();
            return wanted.iter().map(|(index, detail)| self.encode_one(*index, *detail, &mut scratch)).collect();
        }
        let next = std::sync::atomic::AtomicUsize::new(0);
        let work = || {
            let (mut scratch, mut done) = (Vec::new(), Vec::new());
            while let Some((index, detail)) = wanted.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                done.push((*index, self.encode_one(*index, *detail, &mut scratch)));
            }
            done
        };
        let mut done = std::thread::scope(|scope| {
            let helpers: Vec<_> = (1..threads).map(|_| scope.spawn(work)).collect();
            let mut done = work();
            for helper in helpers {
                done.extend(helper.join().map_err(|_| anyhow!("encoding the screen failed"))?);
            }
            anyhow::Ok(done)
        })?;
        done.sort_unstable_by_key(|(index, _)| *index);
        done.into_iter().map(|(_, tile)| tile).collect()
    }

    fn encode_one(&self, index: usize, detail: Detail, scratch: &mut Vec<u8>) -> Result<Tile> {
        let (x, y, width, height) = self.place(index);
        let stride = self.size.0 as usize * 4;
        scratch.clear();
        for line in y..y + height {
            let at = line as usize * stride + x as usize * 4;
            scratch.extend_from_slice(&self.shown[at..at + width as usize * 4]);
        }
        let mut jpeg = Vec::with_capacity(16 * 1024);
        let mut encoder = Encoder::new(&mut jpeg, detail.quality);
        encoder.set_sampling_factor(if detail.full_color { SamplingFactor::F_1_1 } else { SamplingFactor::F_2_2 });
        encoder.encode(scratch, width as u16, height as u16, ColorType::Bgra).context("encode a part of the screen")?;
        Ok(Tile { x, y, width, height, jpeg })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: (u32, u32) = (4000, 4000);

    fn plain(width: u32, height: u32) -> Vec<u8> {
        (0..height).flat_map(|y| (0..width).flat_map(move |x| [(x % 251) as u8, (y % 241) as u8, 90, 0])).collect()
    }

    fn pixels(data: &[u8], width: u32, height: u32) -> Pixels<'_> {
        Pixels { width, height, stride: width as usize * 4, data }
    }

    #[test]
    fn a_picture_fits_the_viewer_and_is_never_enlarged() {
        assert_eq!(sent_size((1920, 1080), (4000, 4000)), (1920, 1080));
        assert_eq!(sent_size((3840, 2160), (1920, 1920)), (1920, 1080));
        assert_eq!(sent_size((1080, 1920), (1000, 960)), (540, 960));
        assert_eq!(sent_size((1920, 1080), (0, 0)), (64, 36));
    }

    #[test]
    fn the_first_picture_is_whole_and_the_next_only_what_changed() {
        let mut stream = Stream::default();
        let now = Instant::now();
        let mut data = plain(500, 300);
        let first = stream.changed(pixels(&data, 500, 300), ROOM, ScreenQuality::Auto, now).unwrap().unwrap();
        assert!(first.whole);
        assert_eq!((first.width, first.height, first.tiles.len()), (500, 300, 6));
        let last = first.tiles.last().unwrap();
        assert_eq!((last.x, last.y, last.width, last.height), (384, 192, 116, 108));
        assert!(first.tiles.iter().all(|tile| tile.jpeg.starts_with(&[0xff, 0xd8])));

        assert_eq!(stream.changed(pixels(&data, 500, 300), ROOM, ScreenQuality::Auto, now).unwrap(), None);
        // One pixel in the second tile of the second row.
        data[(200 * 500 + 200) * 4] ^= 0xff;
        let next = stream.changed(pixels(&data, 500, 300), ROOM, ScreenQuality::Auto, now).unwrap().unwrap();
        assert!(!next.whole);
        assert_eq!(next.seq, first.seq + 1);
        assert_eq!(next.tiles.iter().map(|tile| (tile.x, tile.y)).collect::<Vec<_>>(), [(192, 192)]);
    }

    #[test]
    fn rows_with_a_gap_between_them_read_the_same() {
        let data = plain(200, 50);
        let padded: Vec<u8> = data.chunks(800).flat_map(|row| row.iter().copied().chain([7; 24])).collect();
        let now = Instant::now();
        for room in [ROOM, (100, 100)] {
            let mut stream = Stream::default();
            stream.changed(pixels(&data, 200, 50), room, ScreenQuality::Auto, now).unwrap().unwrap();
            let same = Pixels { width: 200, height: 50, stride: 824, data: &padded };
            assert_eq!(stream.changed(same, room, ScreenQuality::Auto, now).unwrap(), None);
        }
        let short = Pixels { width: 200, height: 50, stride: 800, data: &data[..data.len() - 1] };
        assert!(Stream::default().changed(short, ROOM, ScreenQuality::Auto, now).is_err());
    }

    #[test]
    fn a_new_size_or_a_restart_sends_everything_again() {
        let mut stream = Stream::default();
        let now = Instant::now();
        let data = plain(400, 200);
        stream.changed(pixels(&data, 400, 200), ROOM, ScreenQuality::Auto, now).unwrap().unwrap();
        let smaller = stream.changed(pixels(&data, 400, 200), (200, 200), ScreenQuality::Auto, now).unwrap().unwrap();
        assert!(smaller.whole);
        assert_eq!((smaller.width, smaller.height), (200, 100));
        stream.restart();
        assert!(stream.changed(pixels(&data, 400, 200), (200, 200), ScreenQuality::Auto, now).unwrap().unwrap().whole);
    }

    #[test]
    fn what_stands_still_is_sent_again_in_full_detail_once() {
        let mut stream = Stream::default();
        let start = Instant::now();
        let data = plain(400, 200);
        stream.changed(pixels(&data, 400, 200), ROOM, ScreenQuality::Auto, start).unwrap().unwrap();
        assert!(stream.unfinished(ScreenQuality::Auto));
        assert_eq!(stream.sharper(ScreenQuality::Auto, start).unwrap(), None, "it may still be moving");
        let still = start + STILL;
        let sharp = stream.sharper(ScreenQuality::Auto, still).unwrap().unwrap();
        assert_eq!(sharp.tiles.len(), 6);
        assert!(!sharp.whole);
        assert!(!stream.unfinished(ScreenQuality::Auto));
        assert_eq!(stream.sharper(ScreenQuality::Auto, still).unwrap(), None);
    }

    #[test]
    fn a_slow_connection_gets_less_detail_and_a_fast_one_more() {
        let start = Instant::now();
        let mut pace = Pace::default();
        for seq in 1..=6 {
            let at = start + Duration::from_secs(seq);
            pace.sent(seq, 200_000, at);
            pace.arrived(seq, at + Duration::from_millis(900));
        }
        assert_eq!(pace.level, LEVELS.len() - 1);
        assert!(pace.budget() < 30_000, "{}", pace.budget());
        for seq in 7..=30 {
            let at = start + Duration::from_secs(seq);
            pace.sent(seq, 60_000, at);
            pace.arrived(seq, at + Duration::from_millis(4));
        }
        assert_eq!(pace.level, 0);
        // A number it never sent changes nothing.
        pace.arrived(999, start);
        assert_eq!(pace.level, 0);
    }

    #[test]
    fn a_long_delay_is_not_taken_for_a_slow_connection() {
        let start = Instant::now();
        let mut pace = Pace::default();
        for seq in 1..=20 {
            let at = start + Duration::from_secs(seq);
            let bytes = if seq % 2 == 0 { 100_000 } else { 2_000 };
            pace.sent(seq, bytes, at);
            // 150 ms away, 10 MB a second.
            pace.arrived(seq, at + Duration::from_millis(150) + Duration::from_secs_f64(bytes as f64 / 10_000_000.0));
        }
        assert!(pace.level <= FIRST_LEVEL, "{pace:?}");
    }
}
