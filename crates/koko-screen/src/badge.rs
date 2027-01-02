//! The notice on the controlled screen: who is connected, and a Stop button. Drawn here once as a picture, so it looks
//! the same on every system; each system only puts it in a window above all others.

use std::sync::Arc;

use anyhow::{Context, Result, anyhow};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{Options, Tree, fontdb};

const FONT: &[u8] = include_bytes!("../../../apps/mobile/assets/fonts/Geist-Medium.ttf");
const HEIGHT: f32 = 40.0;
const STOP_WIDTH: f32 = 58.0;
/// From the screen's edge.
pub(crate) const MARGIN: f32 = 14.0;
const MAX_NAME: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Area {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Area {
    pub(crate) fn holds(&self, x: i32, y: i32) -> bool {
        (self.x..self.x + self.width).contains(&x) && (self.y..self.y + self.height).contains(&y)
    }
}

pub(crate) struct Badge {
    pub width: i32,
    pub height: i32,
    /// Blue, green, red, alpha, with the colors already multiplied by alpha.
    pub pixels: Vec<u8>,
    /// Where Stop is.
    pub stop: Area,
}

/// The notice at `scale` pixels to the point.
pub(crate) fn draw(name: &str, control: bool, scale: f32) -> Result<Badge> {
    let text = notice(name, control);
    let mut fonts = fontdb::Database::new();
    fonts.load_font_data(FONT.to_vec());
    // Names in other scripts need the computer's own fonts, which take a moment to list.
    if !text.chars().all(|c| (c as u32) < 0x250 || matches!(c, '’' | '…')) {
        fonts.load_system_fonts();
    }
    let options = Options { fontdb: Arc::new(fonts), font_family: "Geist Medium".into(), ..Options::default() };
    let label =
        format!(r#"<text x="0" y="0" font-family="Geist Medium, Geist" font-weight="500" font-size="13">{}</text>"#, escaped(&text));
    let measured = Tree::from_str(&format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">{label}</svg>"#), &options)
        .context("measure the notice")?;
    let text_width = measured.root().abs_bounding_box().width().max(1.0).ceil();
    let width = 32.0 + text_width + 14.0 + STOP_WIDTH + 6.0;
    let stop_x = width - STOP_WIDTH - 6.0;
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{HEIGHT}">
<rect x="0.5" y="0.5" width="{}" height="{}" rx="{}" fill="#202020" stroke="#454545"/>
<circle cx="19" cy="20" r="4" fill="#FA423E"/>
<g transform="translate(32 24.6)" fill="#F1F0EA">{label}</g>
<rect x="{stop_x}" y="6" width="{STOP_WIDTH}" height="28" rx="14" fill="#F1F0EA"/>
<text x="{}" y="24.6" text-anchor="middle" font-family="Geist Medium, Geist" font-weight="500" font-size="13" fill="#151515">Stop</text>
</svg>"##,
        width - 1.0,
        HEIGHT - 1.0,
        (HEIGHT - 1.0) / 2.0,
        stop_x + STOP_WIDTH / 2.0,
    );
    let tree = Tree::from_str(&svg, &options).context("draw the notice")?;
    let (across, down) = ((width * scale).ceil() as u32, (HEIGHT * scale).ceil() as u32);
    let mut picture = Pixmap::new(across, down).ok_or_else(|| anyhow!("the notice has no size"))?;
    resvg::render(&tree, Transform::from_scale(scale, scale), &mut picture.as_mut());
    let mut pixels = picture.take();
    for pixel in pixels.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    let whole = |length: f32| (length * scale).round() as i32;
    // Easier to hit than it looks.
    let stop = Area { x: whole(stop_x - 4.0), y: 0, width: across as i32 - whole(stop_x - 4.0), height: down as i32 };
    Ok(Badge { width: across as i32, height: down as i32, pixels, stop })
}

fn notice(name: &str, control: bool) -> String {
    let name: String = name.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let name = name.trim();
    let short = if name.chars().count() > MAX_NAME {
        format!("{}…", name.chars().take(MAX_NAME - 1).collect::<String>().trim_end())
    } else if name.is_empty() {
        "A paired device".into()
    } else {
        name.to_owned()
    };
    format!("{short} is {} this computer", if control { "controlling" } else { "watching" })
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Where the notice starts: the middle of the bottom of the area apps may use.
#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn place(area: Area, badge: &Badge, scale: f32) -> (i32, i32) {
    (area.x + (area.width - badge.width) / 2, area.y + area.height - badge.height - (MARGIN * scale).round() as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_notice_says_who_and_what_and_has_a_stop_button() {
        assert_eq!(notice("My iPhone", true), "My iPhone is controlling this computer");
        assert_eq!(notice(" \n", false), "A paired device is watching this computer");
        assert!(notice(&"x".repeat(200), true).starts_with(&format!("{}…", "x".repeat(MAX_NAME - 1))));
        let badge = draw("My iPhone", true, 2.0).unwrap();
        assert_eq!(badge.pixels.len(), (badge.width * badge.height * 4) as usize);
        assert_eq!(badge.height, 80);
        assert!(badge.stop.holds(badge.width - 60, 40) && !badge.stop.holds(60, 40));
        // Light text on the dark ground, light ground behind Stop, nothing in the corner.
        let at = |x: i32, y: i32| &badge.pixels[((y * badge.width + x) * 4) as usize..][..4];
        assert_eq!(at(0, 0)[3], 0);
        assert_eq!(at(badge.width - 100, 14), [0xEA, 0xF0, 0xF1, 0xFF]);
        let text = badge.pixels.as_chunks::<4>().0.iter().filter(|pixel| pixel[1] > 0xC0).count();
        assert!(text > 5000, "{text}");
    }

    #[test]
    fn a_longer_name_makes_a_longer_notice() {
        assert!(draw("My very long device name", true, 1.0).unwrap().width > draw("Mac", true, 1.0).unwrap().width);
        // Markup in a name is text.
        draw("<b>&\"</text>", true, 1.0).unwrap();
    }

    #[test]
    fn it_sits_at_the_bottom_in_the_middle() {
        let badge = Badge { width: 300, height: 40, pixels: Vec::new(), stop: Area { x: 0, y: 0, width: 1, height: 1 } };
        assert_eq!(place(Area { x: 100, y: 0, width: 1000, height: 800 }, &badge, 1.0), (450, 746));
    }
}
