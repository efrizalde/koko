//! Linux with an X11 session: MIT-SHM pictures when DAMAGE says something changed, XTEST for mouse and keys.
//!
//! Wayland keeps programs from both. Its screen sharing portal hands out PipeWire streams, which need a library that
//! Koko's static build cannot load, so a Wayland session is refused with a plain sentence.

use std::collections::HashMap;
use std::os::fd::{FromRawFd, OwnedFd};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use koko_protocol::methods::ComputerPermission;
use koko_protocol::{ScreenButton, ScreenDisplay, ScreenInput, ScreenModifier, ScreenPointer, ScreenPointerShape};
use x11rb::connection::{Connection as _, RequestConnection as _};
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::dpms::ConnectionExt as _;
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::screensaver::ConnectionExt as _;
use x11rb::protocol::shape::{self, ConnectionExt as _};
use x11rb::protocol::shm::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xkb::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::{Event, dpms};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{CURRENT_TIME, NONE};

use crate::badge::{self, Area};
use crate::host::{Look, Screen};
use crate::picture::Pixels;
use crate::{Readiness, Stop};

/// Pixels of wheel movement that make one notch of an X mouse wheel, as `ScreenInput::Wheel` counts them.
const NOTCH: f64 = 100.0;
/// Most notches one event turns into.
const MAX_NOTCHES: i32 = 20;
/// How long programs get to notice that a key means something else now.
const REMAP_SETTLES: Duration = Duration::from_millis(12);
/// Without DAMAGE the whole screen is read to find out whether it changed.
const BLIND_RHYTHM: Duration = Duration::from_millis(66);

pub(crate) fn readiness() -> Readiness {
    Readiness {
        unsupported: unsupported().or_else(|| {
            x11rb::connect(None).err().map(|_| "Koko can't reach this computer's screen. Start it from the signed-in desktop.".into())
        }),
        screen_recording: ComputerPermission::Granted,
        accessibility: ComputerPermission::Granted,
    }
}

pub(crate) fn ask_permission() {}

fn unsupported() -> Option<String> {
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    let kind = std::env::var("XDG_SESSION_TYPE").unwrap_or_default();
    if set("WAYLAND_DISPLAY") || kind == "wayland" {
        // An X display under Wayland shows only some windows, and lets nobody type into the rest.
        return Some("Remote control doesn't work in a Wayland session yet. Sign in with an X11 (Xorg) session to use it.".into());
    }
    (!set("DISPLAY")).then(|| "This computer has no screen that Koko can show.".into())
}

pub(crate) fn open(_control: bool) -> Result<X11> {
    if let Some(reason) = unsupported() {
        bail!(reason);
    }
    X11::open()
}

struct Shared {
    segment: shm::Seg,
    memory: *mut u8,
    size: usize,
}

pub(crate) struct X11 {
    connection: RustConnection,
    root: xproto::Window,
    displays: Vec<(ScreenDisplay, Area)>,
    shared: Option<Shared>,
    /// Pixels read without shared memory.
    copied: Vec<u8>,
    damage: Option<damage::Damage>,
    changed: bool,
    shape: ScreenPointerShape,
    keys: Keys,
    wheel: (f64, f64),
}

impl X11 {
    fn open() -> Result<Self> {
        let (connection, screen) = x11rb::connect(None).context("reach this computer's screen")?;
        let setup = connection.setup();
        let screen = setup.roots.get(screen).ok_or_else(|| anyhow!("this computer has no screen"))?;
        let root = screen.root;
        let depth = screen.root_depth;
        let packed = setup.pixmap_formats.iter().any(|format| format.depth == depth && format.bits_per_pixel == 32);
        if !packed || setup.image_byte_order != xproto::ImageOrder::LSB_FIRST {
            bail!("this screen's color format is not supported");
        }
        if connection.xtest_get_version(2, 2)?.reply().is_err() {
            bail!("this X server takes no mouse or keys from programs (XTEST is off)");
        }
        connection.randr_query_version(1, 5)?.reply().context("this X server is too old (it needs RandR 1.5)")?;
        connection.randr_select_input(root, x11rb::protocol::randr::NotifyMask::SCREEN_CHANGE)?;
        let damage = watch_changes(&connection, root);
        let keys = Keys::read(&connection)?;
        let mut x11 = Self {
            connection,
            root,
            displays: Vec::new(),
            shared: None,
            copied: Vec::new(),
            damage,
            changed: true,
            shape: ScreenPointerShape::Arrow,
            keys,
            wheel: (0.0, 0.0),
        };
        x11.watch_pointer();
        x11.stay_awake();
        x11.displays()?;
        Ok(x11)
    }

    /// Follow the pointer's shape by name.
    fn watch_pointer(&mut self) {
        let watched = (|| {
            self.connection.xfixes_query_version(5, 0).ok()?.reply().ok()?;
            self.connection.xfixes_select_cursor_input(self.root, xfixes::CursorNotifyMask::DISPLAY_CURSOR).ok()?;
            self.connection.xfixes_get_cursor_image_and_name().ok()?.reply().ok()
        })();
        if let Some(cursor) = watched {
            self.shape = shape_named(&String::from_utf8_lossy(&cursor.name));
        }
    }

    /// Wake the screen and hold off its saver while connected. Both end with this connection.
    fn stay_awake(&self) {
        let _ = self.connection.screensaver_suspend(1).map(|request| request.ignore_error());
        let _ = self.connection.force_screen_saver(xproto::ScreenSaver::RESET).map(|request| request.ignore_error());
        if self.connection.extension_information(dpms::X11_EXTENSION_NAME).ok().flatten().is_some() {
            let _ = self.connection.dpms_force_level(dpms::DPMSMode::ON).map(|request| request.ignore_error());
        }
        let _ = self.connection.flush();
    }

    fn hear(&mut self) -> Result<()> {
        while let Some(event) = self.connection.poll_for_event().context("this computer's screen went away")? {
            match event {
                Event::DamageNotify(_) => {
                    self.changed = true;
                    if let Some(damage) = self.damage {
                        self.connection.damage_subtract(damage, NONE, NONE)?.ignore_error();
                    }
                }
                Event::XfixesCursorNotify(cursor) => {
                    let name = if cursor.name == NONE { None } else { self.connection.get_atom_name(cursor.name)?.reply().ok() };
                    self.shape = name.map_or(ScreenPointerShape::Other, |name| shape_named(&String::from_utf8_lossy(&name.name)));
                }
                Event::RandrScreenChangeNotify(_) => {
                    self.displays()?;
                    self.changed = true;
                }
                Event::MappingNotify(_) if !self.keys.own_change() => self.keys = Keys::read(&self.connection)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn area(&self, display: u32) -> Result<Area> {
        self.displays
            .iter()
            .find(|(known, _)| known.id == display)
            .map(|(_, area)| *area)
            .ok_or_else(|| anyhow!("that display is not connected any more"))
    }

    fn grab(&mut self, area: Area) -> Result<Pixels<'_>> {
        let (width, height) = (area.width as u16, area.height as u16);
        let size = area.width as usize * area.height as usize * 4;
        if self.shared.as_ref().is_none_or(|shared| shared.size < size) {
            self.release_shared();
            self.shared = share(&self.connection, size);
        }
        let all = u32::MAX;
        let format = xproto::ImageFormat::Z_PIXMAP.into();
        let data = match &self.shared {
            Some(shared) => {
                self.connection
                    .shm_get_image(self.root, area.x as i16, area.y as i16, width, height, all, format, shared.segment, 0)?
                    .reply()
                    .context("read the screen")?;
                // SAFETY: `memory` maps `shared.size >= size` bytes until `release_shared`, which needs `&mut self`. The
                // server has answered, so it is done writing them.
                unsafe { std::slice::from_raw_parts(shared.memory, size) }
            }
            None => {
                let image = self
                    .connection
                    .get_image(xproto::ImageFormat::Z_PIXMAP, self.root, area.x as i16, area.y as i16, width, height, all)?
                    .reply()
                    .context("read the screen")?;
                self.copied = image.data;
                &self.copied
            }
        };
        Ok(Pixels { width: area.width as u32, height: area.height as u32, stride: area.width as usize * 4, data })
    }

    fn release_shared(&mut self) {
        if let Some(shared) = self.shared.take() {
            let _ = self.connection.shm_detach(shared.segment).map(|request| request.ignore_error());
            // SAFETY: the mapping made in `share`, unmapped once; nothing borrows it while `&mut self` is held.
            unsafe { libc::munmap(shared.memory.cast(), shared.size) };
        }
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        self.connection.xtest_fake_input(kind, detail, CURRENT_TIME, self.root, x, y, 0)?.ignore_error();
        Ok(())
    }

    fn point(&self, display: u32, x: f64, y: f64) -> Result<()> {
        let area = self.area(display)?;
        let along = |start: i32, length: i32, share: f64| {
            (start + ((share.clamp(0.0, 1.0) * length as f64) as i32).min(length - 1)).clamp(0, i16::MAX as i32) as i16
        };
        self.fake(xproto::MOTION_NOTIFY_EVENT, 0, along(area.x, area.width, x), along(area.y, area.height, y))
    }

    fn click(&self, button: u8, down: bool) -> Result<()> {
        self.fake(if down { xproto::BUTTON_PRESS_EVENT } else { xproto::BUTTON_RELEASE_EVENT }, button, 0, 0)
    }

    fn key(&self, code: u8, down: bool) -> Result<()> {
        self.fake(if down { xproto::KEY_PRESS_EVENT } else { xproto::KEY_RELEASE_EVENT }, code, 0, 0)
    }

    /// Do something with modifiers held around it.
    fn with(&self, modifiers: &[ScreenModifier], what: impl FnOnce() -> Result<()>) -> Result<()> {
        let codes: Vec<u8> =
            modifiers.iter().filter_map(|modifier| self.keys.find(modifier_symbol(*modifier)).map(|(code, _)| code)).collect();
        for code in &codes {
            self.key(*code, true)?;
        }
        let done = what();
        for code in codes.iter().rev() {
            self.key(*code, false)?;
        }
        done
    }

    fn tap(&self, code: u8, shift: bool) -> Result<()> {
        let shift: &[ScreenModifier] = if shift { &[ScreenModifier::Shift] } else { &[] };
        self.with(shift, || {
            self.key(code, true)?;
            self.key(code, false)
        })
    }

    fn press_key(&mut self, key: &str, modifiers: &[ScreenModifier]) -> Result<()> {
        let symbol = key_symbol(key).ok_or_else(|| anyhow!("this computer has no such key"))?;
        let (code, shift) = match self.keys.find(symbol) {
            Some(found) => found,
            None => (self.keys.lend(&self.connection, symbol)?, false),
        };
        let mut held = modifiers.to_vec();
        if shift && !held.contains(&ScreenModifier::Shift) {
            held.push(ScreenModifier::Shift);
        }
        self.with(&held, || self.tap(code, false))
    }

    fn type_text(&mut self, text: &str) -> Result<()> {
        // Another layout group is active: the letters the plain keys give are not the ones on them.
        let group = self.connection.xkb_get_state(xkb::ID::USE_CORE_KBD.into()).ok().and_then(|request| request.reply().ok());
        let first_group = group.is_none_or(|state| u8::from(state.group) == 0);
        // Caps Lock turns letters over; Shift with it turns them back.
        let caps = self.connection.query_pointer(self.root)?.reply()?.mask.contains(xproto::KeyButMask::LOCK);
        for c in text.chars() {
            let symbol = match c {
                '\r' => continue,
                '\n' => 0xff0d,
                '\t' => 0xff09,
                c if c.is_control() => continue,
                c => character_symbol(c),
            };
            match self.keys.find(symbol).filter(|_| first_group || symbol >= 0xff00) {
                Some((code, shift)) => self.tap(code, shift != (caps && c.is_alphabetic()))?,
                None => {
                    let code = self.keys.lend(&self.connection, symbol)?;
                    self.tap(code, false)?;
                }
            }
        }
        Ok(())
    }

    fn turn_wheel(&mut self, dx: f64, dy: f64) -> Result<()> {
        for (left, turned, back, forth) in [(&mut self.wheel.1, dy, 4, 5), (&mut self.wheel.0, dx, 6, 7)] {
            // A turn the other way starts afresh.
            if *left * turned < 0.0 {
                *left = 0.0;
            }
            *left += if turned.is_finite() { turned } else { 0.0 };
            let notches = (*left / NOTCH) as i32;
            *left -= notches as f64 * NOTCH;
            let button = if notches < 0 { back } else { forth };
            for _ in 0..notches.abs().min(MAX_NOTCHES) {
                self.connection.xtest_fake_input(xproto::BUTTON_PRESS_EVENT, button, CURRENT_TIME, self.root, 0, 0, 0)?.ignore_error();
                self.connection.xtest_fake_input(xproto::BUTTON_RELEASE_EVENT, button, CURRENT_TIME, self.root, 0, 0, 0)?.ignore_error();
            }
        }
        Ok(())
    }
}

impl Screen for X11 {
    fn displays(&mut self) -> Result<Vec<ScreenDisplay>> {
        let found = self.connection.randr_get_monitors(self.root, true)?.reply().context("list the displays")?;
        self.displays.clear();
        for (index, monitor) in found.monitors.iter().filter(|monitor| monitor.width > 0 && monitor.height > 0).enumerate() {
            let name = self.connection.get_atom_name(monitor.name)?.reply().map(|name| String::from_utf8_lossy(&name.name).into_owned());
            let area = Area { x: monitor.x.into(), y: monitor.y.into(), width: monitor.width.into(), height: monitor.height.into() };
            let display = ScreenDisplay {
                // The name's number stays the same when another display comes or goes.
                id: monitor.name,
                name: name.ok().filter(|name| !name.is_empty()).unwrap_or_else(|| format!("Display {}", index + 1)),
                width: monitor.width.into(),
                height: monitor.height.into(),
                primary: monitor.primary,
            };
            self.displays.push((display, area));
        }
        if self.displays.is_empty() {
            bail!("no display is connected");
        }
        Ok(self.displays.iter().map(|(display, _)| display.clone()).collect())
    }

    fn look(&mut self, display: u32, _room: (u32, u32), fresh: bool) -> Result<Look<'_>> {
        self.hear()?;
        if !fresh && !self.changed && self.damage.is_some() {
            return Ok(Look::Same);
        }
        self.changed = false;
        let area = self.area(display)?;
        self.grab(area).map(Look::Picture)
    }

    fn pointer(&mut self, display: u32) -> Option<ScreenPointer> {
        let area = self.area(display).ok()?;
        let at = self.connection.query_pointer(self.root).ok()?.reply().ok()?;
        Some(ScreenPointer {
            x: (at.root_x as i32 - area.x) as f64 / area.width as f64,
            y: (at.root_y as i32 - area.y) as f64 / area.height as f64,
            shape: self.shape,
        })
    }

    fn act(&mut self, display: u32, event: &ScreenInput) -> Result<()> {
        match event {
            ScreenInput::Move { x, y } => self.point(display, *x, *y)?,
            ScreenInput::Press { x, y, button, modifiers, .. } => {
                self.point(display, *x, *y)?;
                self.with(modifiers, || self.click(button_number(*button), true))?;
            }
            ScreenInput::Release { x, y, button } => {
                self.point(display, *x, *y)?;
                self.click(button_number(*button), false)?;
            }
            ScreenInput::Wheel { x, y, dx, dy, modifiers } => {
                self.point(display, *x, *y)?;
                let codes: Vec<u8> =
                    modifiers.iter().filter_map(|modifier| self.keys.find(modifier_symbol(*modifier)).map(|(code, _)| code)).collect();
                for code in &codes {
                    self.key(*code, true)?;
                }
                let turned = self.turn_wheel(*dx, *dy);
                for code in codes.iter().rev() {
                    self.key(*code, false)?;
                }
                turned?;
            }
            ScreenInput::Key { key, modifiers } => self.press_key(key, modifiers)?,
            ScreenInput::Text { text } => self.type_text(text)?,
        }
        self.connection.flush().context("this computer's screen went away")
    }

    fn rhythm(&self) -> Duration {
        if self.damage.is_some() { Duration::ZERO } else { BLIND_RHYTHM }
    }
}

impl Drop for X11 {
    fn drop(&mut self) {
        self.release_shared();
        self.keys.give_back(&self.connection);
        // The server takes in everything sent before the process ends.
        let _ = self.connection.sync();
    }
}

fn watch_changes(connection: &RustConnection, root: xproto::Window) -> Option<damage::Damage> {
    connection.damage_query_version(1, 1).ok()?.reply().ok()?;
    let id = connection.generate_id().ok()?;
    connection.damage_create(id, root, damage::ReportLevel::NON_EMPTY).ok()?.check().ok()?;
    Some(id)
}

/// Memory both this process and the X server see. `None` for a server on another machine.
fn share(connection: &RustConnection, size: usize) -> Option<Shared> {
    let version = connection.shm_query_version().ok()?.reply().ok()?;
    if (version.major_version, version.minor_version) < (1, 2) {
        return None;
    }
    // SAFETY: a new anonymous file with a constant name; the descriptor is owned right away.
    let file = unsafe {
        let file = libc::memfd_create(c"koko-screen".as_ptr(), libc::MFD_CLOEXEC);
        if file < 0 {
            return None;
        }
        OwnedFd::from_raw_fd(file)
    };
    use std::os::fd::AsRawFd as _;
    // SAFETY: `file` is open for writing, and `size` is what is mapped below.
    if unsafe { libc::ftruncate(file.as_raw_fd(), size as libc::off_t) } != 0 {
        return None;
    }
    // SAFETY: a fresh mapping of a file that is exactly `size` long; checked before use.
    let memory =
        unsafe { libc::mmap(std::ptr::null_mut(), size, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, file.as_raw_fd(), 0) };
    if memory == libc::MAP_FAILED {
        return None;
    }
    let attached = (|| {
        let segment = connection.generate_id().ok()?;
        connection.shm_attach_fd(segment, file, false).ok()?.check().ok()?;
        Some(segment)
    })();
    match attached {
        Some(segment) => Some(Shared { segment, memory: memory.cast(), size }),
        None => {
            // SAFETY: the mapping made above, which nothing else has seen.
            unsafe { libc::munmap(memory, size) };
            None
        }
    }
}

fn button_number(button: ScreenButton) -> u8 {
    match button {
        ScreenButton::Left => 1,
        ScreenButton::Middle => 2,
        ScreenButton::Right => 3,
    }
}

/// Cursor themes name shapes by the old X font or by CSS.
fn shape_named(name: &str) -> ScreenPointerShape {
    match name {
        "default" | "left_ptr" | "arrow" | "top_left_arrow" => ScreenPointerShape::Arrow,
        "text" | "xterm" | "ibeam" => ScreenPointerShape::Text,
        "pointer" | "hand" | "hand1" | "hand2" | "pointing_hand" => ScreenPointerShape::Hand,
        "crosshair" | "cross" | "tcross" => ScreenPointerShape::Cross,
        "move" | "fleur" | "all-scroll" | "grabbing" | "grab" => ScreenPointerShape::Move,
        "ew-resize" | "col-resize" | "e-resize" | "w-resize" | "sb_h_double_arrow" | "left_side" | "right_side" => {
            ScreenPointerShape::ResizeLeftRight
        }
        "ns-resize" | "row-resize" | "n-resize" | "s-resize" | "sb_v_double_arrow" | "top_side" | "bottom_side" => {
            ScreenPointerShape::ResizeUpDown
        }
        "wait" | "watch" | "progress" | "left_ptr_watch" => ScreenPointerShape::Wait,
        "not-allowed" | "no-drop" | "crossed_circle" | "forbidden" => ScreenPointerShape::Blocked,
        _ => ScreenPointerShape::Other,
    }
}

fn modifier_symbol(modifier: ScreenModifier) -> u32 {
    match modifier {
        ScreenModifier::Ctrl => 0xffe3,
        ScreenModifier::Alt => 0xffe9,
        ScreenModifier::Shift => 0xffe1,
        ScreenModifier::Meta => 0xffeb,
    }
}

/// X's number for a character.
fn character_symbol(c: char) -> u32 {
    match c as u32 {
        latin @ (0x20..=0x7e | 0xa0..=0xff) => latin,
        other => 0x0100_0000 | other,
    }
}

fn key_symbol(key: &str) -> Option<u32> {
    let mut characters = key.chars();
    if let (Some(c), None) = (characters.next(), characters.next()) {
        return (!c.is_control()).then(|| character_symbol(c));
    }
    Some(match key {
        "enter" => 0xff0d,
        "tab" => 0xff09,
        "escape" => 0xff1b,
        "backspace" => 0xff08,
        "delete" => 0xffff,
        "insert" => 0xff63,
        "space" => 0x20,
        "left" => 0xff51,
        "up" => 0xff52,
        "right" => 0xff53,
        "down" => 0xff54,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "end" => 0xff57,
        "home" => 0xff50,
        "meta" => 0xffeb,
        _ => {
            let number: u32 = key.strip_prefix('f')?.parse().ok()?;
            (1..=24).contains(&number).then_some(0xffbd + number)?
        }
    })
}

/// Which key gives which symbol, and the unused keys lent to symbols no key gives.
struct Keys {
    first: u8,
    per_key: usize,
    symbols: Vec<u32>,
    found: HashMap<u32, (u8, bool)>,
    spare: Vec<u8>,
    /// The symbol each spare key gives now, the latest last.
    lent: Vec<(u8, u32)>,
    changed_at: Option<Instant>,
}

impl Keys {
    fn read(connection: &RustConnection) -> Result<Self> {
        let setup = connection.setup();
        let (first, last) = (setup.min_keycode, setup.max_keycode);
        let mapping = connection.get_keyboard_mapping(first, last - first + 1)?.reply().context("read the keyboard layout")?;
        Ok(Self::of(first, mapping.keysyms_per_keycode as usize, mapping.keysyms))
    }

    fn of(first: u8, per_key: usize, symbols: Vec<u32>) -> Self {
        let mut found = HashMap::new();
        let mut spare = Vec::new();
        for (index, key) in symbols.chunks(per_key.max(1)).enumerate() {
            let code = first.saturating_add(index as u8);
            if key.iter().all(|symbol| *symbol == 0) {
                spare.push(code);
            }
            for (shift, symbol) in [(false, key.first()), (true, key.get(1))] {
                let Some(symbol) = symbol.copied().filter(|symbol| *symbol != 0) else { continue };
                // A plain key before one that needs Shift.
                let known = found.entry(symbol).or_insert((code, shift));
                if known.1 && !shift {
                    *known = (code, shift);
                }
            }
        }
        // The last keys: the first ones may be media keys that a program watches by number.
        spare.reverse();
        spare.truncate(12);
        Self { first, per_key, symbols, found, spare, lent: Vec::new(), changed_at: None }
    }

    fn find(&self, symbol: u32) -> Option<(u8, bool)> {
        self.found.get(&symbol).copied()
    }

    /// Whether the layout was just changed here, so the news of it is no reason to read it again.
    fn own_change(&self) -> bool {
        self.changed_at.is_some_and(|at| at.elapsed() < Duration::from_secs(1))
    }

    /// A key that gives `symbol`, from the unused ones.
    fn lend(&mut self, connection: &RustConnection, symbol: u32) -> Result<u8> {
        if let Some(at) = self.lent.iter().position(|(_, given)| *given == symbol) {
            let lent = self.lent.remove(at);
            self.lent.push(lent);
            return Ok(lent.0);
        }
        let free = self.spare.iter().copied().find(|code| self.lent.iter().all(|(lent, _)| lent != code));
        let code = match free {
            Some(code) => code,
            None if self.lent.is_empty() => bail!("this keyboard layout has no free key for that character"),
            None => {
                // What was typed with it must have arrived before it means something else.
                connection.sync()?;
                std::thread::sleep(REMAP_SETTLES);
                self.lent.remove(0).0
            }
        };
        let row = vec![symbol; self.per_key.max(1)];
        connection.change_keyboard_mapping(1, code, row.len() as u8, &row)?.check().context("type that character")?;
        self.changed_at = Some(Instant::now());
        self.lent.push((code, symbol));
        std::thread::sleep(REMAP_SETTLES);
        Ok(code)
    }

    fn give_back(&mut self, connection: &RustConnection) {
        if self.lent.is_empty() {
            return;
        }
        // The program that got the last character may still be reading it.
        let _ = connection.sync();
        std::thread::sleep(REMAP_SETTLES);
        for (code, _) in std::mem::take(&mut self.lent) {
            let at = (code - self.first) as usize * self.per_key;
            if let Some(row) = self.symbols.get(at..at + self.per_key) {
                let _ = connection.change_keyboard_mapping(1, code, row.len() as u8, row).map(|request| request.ignore_error());
            }
        }
    }
}

// ---- the notice ----

/// Show the notice for as long as the process lives, and start the work once it is up.
pub(crate) fn with_notice(name: &str, control: bool, stop: Stop, work: impl FnOnce()) -> Result<()> {
    if let Some(reason) = unsupported() {
        bail!(reason);
    }
    let (connection, number) = x11rb::connect(None).context("reach this computer's screen")?;
    let screen = connection.setup().roots.get(number).ok_or_else(|| anyhow!("this computer has no screen"))?.clone();
    let notice = Notice::put_up(&connection, &screen, name, control).context("show the notice on this screen")?;
    work();
    notice.watch(&connection, screen.root, &stop)
}

struct Notice {
    window: xproto::Window,
    picture: xproto::Pixmap,
    context: xproto::Gcontext,
    badge: badge::Badge,
}

impl Notice {
    fn put_up(connection: &RustConnection, screen: &xproto::Screen, name: &str, control: bool) -> Result<Self> {
        let scale = scale(connection, screen);
        let badge = badge::draw(name, control, scale)?;
        let (width, height) = (badge.width as u16, badge.height as u16);
        let (x, y) = badge::place(apps_area(connection, screen), &badge, scale);
        let window = connection.generate_id()?;
        // Outside the window manager's reach: it cannot be covered, minimized or moved to another desktop.
        let look = xproto::CreateWindowAux::new().override_redirect(1).background_pixel(0x20_20_20).event_mask(
            xproto::EventMask::EXPOSURE
                | xproto::EventMask::BUTTON_PRESS
                | xproto::EventMask::BUTTON_RELEASE
                | xproto::EventMask::BUTTON1_MOTION
                | xproto::EventMask::VISIBILITY_CHANGE,
        );
        connection
            .create_window(
                x11rb::COPY_DEPTH_FROM_PARENT,
                window,
                screen.root,
                x as i16,
                y as i16,
                width,
                height,
                0,
                xproto::WindowClass::INPUT_OUTPUT,
                x11rb::COPY_FROM_PARENT,
                &look,
            )?
            .check()?;
        connection.change_property8(
            xproto::PropMode::REPLACE,
            window,
            xproto::AtomEnum::WM_NAME,
            xproto::AtomEnum::STRING,
            b"Koko remote control",
        )?;
        let context = connection.generate_id()?;
        connection.create_gc(context, window, &xproto::CreateGCAux::new())?;
        let picture = connection.generate_id()?;
        connection.create_pixmap(screen.root_depth, picture, window, width, height)?;
        // Row by row chunks keep each request under the server's size limit.
        let row = badge.width as usize * 4;
        for (index, rows) in badge.pixels.chunks(row * 32).enumerate() {
            let lines = (rows.len() / row) as u16;
            let top = (index * 32) as i16;
            connection.put_image(xproto::ImageFormat::Z_PIXMAP, picture, context, width, lines, 0, top, 0, screen.root_depth, rows)?;
        }
        // Round ends, where the server can cut a window to shape.
        if connection.extension_information(shape::X11_EXTENSION_NAME)?.is_some() {
            let mask = connection.generate_id()?;
            connection.create_pixmap(1, mask, window, width, height)?;
            let cut = connection.generate_id()?;
            connection.create_gc(cut, mask, &xproto::CreateGCAux::new().foreground(1).background(0))?;
            let bits = outline(connection.setup(), &badge);
            connection.put_image(xproto::ImageFormat::XY_BITMAP, mask, cut, width, height, 0, 0, 0, 1, &bits)?;
            connection.shape_mask(shape::SO::SET, shape::SK::BOUNDING, window, 0, 0, mask)?;
            connection.free_gc(cut)?;
            connection.free_pixmap(mask)?;
        }
        connection.map_window(window)?.check()?;
        let notice = Self { window, picture, context, badge };
        notice.paint(connection)?;
        connection.sync()?;
        Ok(notice)
    }

    fn paint(&self, connection: &RustConnection) -> Result<()> {
        connection.copy_area(self.picture, self.window, self.context, 0, 0, 0, 0, self.badge.width as u16, self.badge.height as u16)?;
        connection.flush()?;
        Ok(())
    }

    fn raise(&self, connection: &RustConnection) -> Result<()> {
        connection.configure_window(self.window, &xproto::ConfigureWindowAux::new().stack_mode(xproto::StackMode::ABOVE))?;
        connection.flush()?;
        Ok(())
    }

    /// Paint, move and stay on top until Stop is pressed or the process ends.
    fn watch(self, connection: &RustConnection, root: xproto::Window, stop: &Stop) -> Result<()> {
        // Where the notice was taken hold of, and whether it was on Stop.
        let mut held: Option<(i16, i16)> = None;
        let mut raised = Instant::now();
        loop {
            match connection.wait_for_event().context("this computer's screen went away")? {
                Event::Expose(_) => self.paint(connection)?,
                Event::VisibilityNotify(event) if event.state != xproto::Visibility::UNOBSCURED => {
                    // Another program that also insists on being on top gets a moment between turns.
                    let since = raised.elapsed();
                    if since < Duration::from_millis(250) {
                        std::thread::sleep(Duration::from_millis(250) - since);
                    }
                    self.raise(connection)?;
                    raised = Instant::now();
                }
                Event::ButtonPress(event) if event.detail == 1 => held = Some((event.event_x, event.event_y)),
                Event::MotionNotify(event) => {
                    if let Some((x, y)) = held.filter(|(x, y)| !self.badge.stop.holds((*x).into(), (*y).into())) {
                        let place = connection.get_geometry(root)?.reply()?;
                        let to =
                            |at: i16, held: i16, room: u16, length: i32| (at as i32 - held as i32).clamp(0, (room as i32 - length).max(0));
                        let moved = xproto::ConfigureWindowAux::new().x(to(event.root_x, x, place.width, self.badge.width)).y(to(
                            event.root_y,
                            y,
                            place.height,
                            self.badge.height,
                        ));
                        connection.configure_window(self.window, &moved)?;
                        connection.flush()?;
                    }
                }
                Event::ButtonRelease(event) if event.detail == 1 => {
                    let on_stop = |x: i16, y: i16| self.badge.stop.holds(x.into(), y.into());
                    if held.take().is_some_and(|(x, y)| on_stop(x, y)) && on_stop(event.event_x, event.event_y) {
                        connection.unmap_window(self.window)?;
                        connection.flush()?;
                        stop.press();
                    }
                }
                _ => {}
            }
        }
    }
}

/// The picture's outline as one bit a pixel, in the server's own order.
fn outline(setup: &xproto::Setup, badge: &badge::Badge) -> Vec<u8> {
    let pad = (setup.bitmap_format_scanline_pad as usize).max(8);
    let row = (badge.width as usize).div_ceil(pad) * pad / 8;
    let mut bits = vec![0u8; row * badge.height as usize];
    let first_low = setup.bitmap_format_bit_order == xproto::ImageOrder::LSB_FIRST;
    for (index, pixel) in badge.pixels.as_chunks::<4>().0.iter().enumerate() {
        if pixel[3] > 127 {
            let (x, y) = (index % badge.width as usize, index / badge.width as usize);
            bits[y * row + x / 8] |= if first_low { 1 << (x % 8) } else { 0x80 >> (x % 8) };
        }
    }
    bits
}

/// Pixels to the point: the desktop's own text scale, else from the display's density.
fn scale(connection: &RustConnection, screen: &xproto::Screen) -> f32 {
    let resources = connection
        .get_property(false, screen.root, xproto::AtomEnum::RESOURCE_MANAGER, xproto::AtomEnum::STRING, 0, 65_536)
        .ok()
        .and_then(|request| request.reply().ok())
        .map(|reply| String::from_utf8_lossy(&reply.value).into_owned())
        .unwrap_or_default();
    let dpi = resources.lines().find_map(|line| line.strip_prefix("Xft.dpi:")?.trim().parse::<f32>().ok());
    (dpi.unwrap_or(96.0) / 96.0).clamp(1.0, 4.0)
}

/// The main display without panels and docks.
fn apps_area(connection: &RustConnection, screen: &xproto::Screen) -> Area {
    let whole = Area { x: 0, y: 0, width: screen.width_in_pixels.into(), height: screen.height_in_pixels.into() };
    let main = (|| {
        let found = connection.randr_get_monitors(screen.root, true).ok()?.reply().ok()?;
        let main = found.monitors.iter().find(|monitor| monitor.primary).or(found.monitors.first())?;
        Some(Area { x: main.x.into(), y: main.y.into(), width: main.width.into(), height: main.height.into() })
    })()
    .unwrap_or(whole);
    let free = (|| {
        let name = connection.intern_atom(true, b"_NET_WORKAREA").ok()?.reply().ok()?.atom;
        let area = connection.get_property(false, screen.root, name, xproto::AtomEnum::CARDINAL, 0, 4).ok()?.reply().ok()?;
        let sides: Vec<i32> = area.value32()?.map(|side| side as i32).collect();
        let [x, y, width, height] = sides[..] else { return None };
        Some(Area { x, y, width, height })
    })();
    // The free area spans all displays: only what it leaves of the main one counts.
    let Some(free) = free else { return main };
    let (left, top) = (main.x.max(free.x), main.y.max(free.y));
    let (right, bottom) = ((main.x + main.width).min(free.x + free.width), (main.y + main.height).min(free.y + free.height));
    if right - left < 200 || bottom - top < 100 { main } else { Area { x: left, y: top, width: right - left, height: bottom - top } }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_have_x_names() {
        assert_eq!(key_symbol("a"), Some(0x61));
        assert_eq!(key_symbol("é"), Some(0xe9));
        assert_eq!(key_symbol("€"), Some(0x0100_20ac));
        assert_eq!(key_symbol("f1"), Some(0xffbe));
        assert_eq!(key_symbol("f12"), Some(0xffc9));
        assert_eq!(key_symbol("f25"), None);
        assert_eq!(key_symbol("enter"), Some(0xff0d));
        assert_eq!(key_symbol("nonsense"), None);
        assert_eq!(key_symbol(""), None);
    }

    #[test]
    fn a_plain_key_wins_over_one_that_needs_shift() {
        // Two keys give "1": the first only with Shift. The third gives nothing.
        let keys = Keys::of(8, 2, vec![0x26, 0x31, 0x31, 0x21, 0, 0]);
        assert_eq!(keys.find(0x31), Some((9, false)));
        assert_eq!(keys.find(0x21), Some((9, true)));
        assert_eq!(keys.find(0x61), None);
        assert_eq!(keys.spare, [10]);
    }

    #[test]
    fn pointer_shapes_are_known_by_both_kinds_of_name() {
        assert_eq!(shape_named("xterm"), ScreenPointerShape::Text);
        assert_eq!(shape_named("text"), ScreenPointerShape::Text);
        assert_eq!(shape_named("col-resize"), ScreenPointerShape::ResizeLeftRight);
        assert_eq!(shape_named("my-own"), ScreenPointerShape::Other);
    }
}
