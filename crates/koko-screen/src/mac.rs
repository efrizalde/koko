//! macOS: ScreenCaptureKit for pictures, `CGEvent` for mouse and keys.
//!
//! Both need a permission that the person gives in System Settings, Screen Recording and Accessibility. The lock screen
//! belongs to the system: while it is up the viewer is told so.

use std::collections::HashMap;
use std::ffi::{c_int, c_void};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchRetained};
use koko_protocol::methods::ComputerPermission;
use koko_protocol::{ScreenButton, ScreenDisplay, ScreenInput, ScreenModifier, ScreenPointer, ScreenPointerShape};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AllocAnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSColor, NSCursor, NSEvent, NSImage, NSPanel, NSScreen, NSView,
    NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_core_foundation::{CFBoolean, CFData, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect};
use objc2_core_graphics::{
    CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGDataProvider, CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayIsBuiltin,
    CGDisplayMode, CGError, CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventType,
    CGGetActiveDisplayList, CGImage, CGImageAlphaInfo, CGImageByteOrderInfo, CGMainDisplayID, CGMouseButton, CGPreflightPostEventAccess,
    CGPreflightScreenCaptureAccess, CGRequestPostEventAccess, CGRequestScreenCaptureAccess, CGScrollEventUnit,
    CGSessionCopyCurrentDictionary,
};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow, CVPixelBufferGetHeight, CVPixelBufferGetWidth, CVPixelBufferLockBaseAddress,
    CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress, kCVPixelFormatType_32BGRA,
};
use objc2_foundation::{NSArray, NSError, NSPoint, NSRect, NSSize};
use objc2_screen_capture_kit::{
    SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamOutput, SCStreamOutputType,
};

use crate::badge::{self, Area, Badge};
use crate::host::{Look, Screen};
use crate::picture::{Pixels, sent_size};
use crate::{Readiness, Stop};

/// Longest ScreenCaptureKit may take to answer.
const ANSWER: Duration = Duration::from_secs(10);
/// Between looks at whether the screen is locked, and at the keyboard layout.
const LOCK_EVERY: Duration = Duration::from_millis(250);
const LAYOUT_EVERY: Duration = Duration::from_secs(2);
/// Most characters one keyboard event carries.
const TYPED_AT_ONCE: usize = 20;

pub(crate) fn readiness() -> Readiness {
    let given = |given: bool| if given { ComputerPermission::Granted } else { ComputerPermission::Missing };
    Readiness {
        unsupported: displays().is_empty().then(|| "This Mac has no screen that Koko can show.".into()),
        screen_recording: given(CGPreflightScreenCaptureAccess()),
        accessibility: given(CGPreflightPostEventAccess()),
    }
}

pub(crate) fn ask_permission() {
    if !CGPreflightScreenCaptureAccess() {
        CGRequestScreenCaptureAccess();
    }
    if !CGPreflightPostEventAccess() {
        CGRequestPostEventAccess();
    }
}

pub(crate) fn open(control: bool) -> Result<Mac> {
    if !CGPreflightScreenCaptureAccess() {
        bail!(
            "macOS doesn't let Koko record this screen. Allow it in System Settings, Privacy & Security, Screen & System Audio Recording."
        );
    }
    if control && !CGPreflightPostEventAccess() {
        bail!("macOS doesn't let Koko use the mouse and keyboard. Allow it in System Settings, Privacy & Security, Accessibility.");
    }
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState);
    let mut mac = Mac {
        displays: Vec::new(),
        capture: None,
        pixels: Pixel::default(),
        seen: 0,
        locked: false,
        lock_seen: None,
        source,
        down: None,
        keys: Keys::default(),
        keys_seen: None,
        _awake: Awake::start(),
    };
    mac.displays()?;
    Ok(mac)
}

/// Keeps the Mac and its display awake while connected.
struct Awake(Option<Child>);

impl Awake {
    fn start() -> Self {
        let caffeinate = |arguments: &[&str]| {
            Command::new("/usr/bin/caffeinate")
                .args(arguments)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .ok()
        };
        // Lights a display that is asleep, as a key press would.
        if let Some(mut wake) = caffeinate(&["-u", "-t", "2"]) {
            std::thread::spawn(move || wake.wait());
        }
        Self(caffeinate(&["-dis", "-w", &std::process::id().to_string()]))
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

struct Display {
    shown: ScreenDisplay,
    /// In points, with the origin at the top left of the main display.
    bounds: CGRect,
}

fn displays() -> Vec<Display> {
    let mut ids = [0u32; 16];
    let mut count = 0;
    // SAFETY: room for as many ids as the call is told there is, and a count, both outliving it.
    let listed = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if listed != CGError::Success {
        return Vec::new();
    }
    let main = CGMainDisplayID();
    ids.iter()
        .take(count as usize)
        .enumerate()
        .map(|(index, id)| {
            let bounds = CGDisplayBounds(*id);
            let mode = CGDisplayCopyDisplayMode(*id);
            let (mut width, mut height) =
                (CGDisplayMode::pixel_width(mode.as_deref()) as u32, CGDisplayMode::pixel_height(mode.as_deref()) as u32);
            // A turned display's mode is unturned.
            if (width > height) != (bounds.size.width > bounds.size.height) {
                std::mem::swap(&mut width, &mut height);
            }
            if width == 0 || height == 0 {
                (width, height) = (bounds.size.width as u32, bounds.size.height as u32);
            }
            let name = if CGDisplayIsBuiltin(*id) { "Built-in display".into() } else { format!("Display {}", index + 1) };
            Display { shown: ScreenDisplay { id: *id, name, width, height, primary: *id == main }, bounds }
        })
        .filter(|display| display.shown.width > 0 && display.shown.height > 0)
        .collect()
}

#[derive(Default)]
struct Pixel {
    width: u32,
    height: u32,
    stride: usize,
    data: Vec<u8>,
}

/// The newest picture ScreenCaptureKit handed over, from its queue to our thread.
#[derive(Default)]
struct Slot {
    number: u64,
    picture: Pixel,
    ended: Option<String>,
}

type Shared = Arc<Mutex<Slot>>;

fn open_slot(slot: &Shared) -> MutexGuard<'_, Slot> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

define_class!(
    // SAFETY: NSObject has no rules for subclasses, and this one has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "KokoScreenReceiver"]
    #[ivars = Shared]
    struct Receiver;

    // SAFETY: NSObjectProtocol has no rules of its own.
    unsafe impl NSObjectProtocol for Receiver {}

    // SAFETY: the method has the signature the protocol gives it.
    unsafe impl SCStreamOutput for Receiver {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn took(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            if kind == SCStreamOutputType::Screen {
                // SAFETY: ScreenCaptureKit hands over a live sample for the length of this call.
                unsafe { keep(sample, self.ivars()) };
            }
        }
    }

    // SAFETY: the method has the signature the protocol gives it.
    unsafe impl SCStreamDelegate for Receiver {
        #[unsafe(method(stream:didStopWithError:))]
        fn stopped(&self, _stream: &SCStream, error: &NSError) {
            open_slot(self.ivars()).ended = Some(error.localizedDescription().to_string());
        }
    }
);

impl Receiver {
    fn new(slot: Shared) -> Retained<Self> {
        let this = Self::alloc().set_ivars(slot);
        // SAFETY: NSObject's `init`.
        unsafe { msg_send![super(this), init] }
    }
}

/// Copy a sample's picture out, since the system takes its memory back. A sample without one says nothing changed.
///
/// # Safety
/// `sample` must be a live sample buffer.
unsafe fn keep(sample: &CMSampleBuffer, slot: &Shared) {
    // SAFETY: the picture is locked while it is read, and `stride * height` bytes from its base address are its own.
    unsafe {
        let Some(picture) = sample.image_buffer() else { return };
        if CVPixelBufferLockBaseAddress(&picture, CVPixelBufferLockFlags::ReadOnly) != 0 {
            return;
        }
        let (width, height) = (CVPixelBufferGetWidth(&picture), CVPixelBufferGetHeight(&picture));
        let (stride, base) = (CVPixelBufferGetBytesPerRow(&picture), CVPixelBufferGetBaseAddress(&picture));
        if !base.is_null() && width > 0 && height > 0 && stride >= width * 4 {
            let mut slot = open_slot(slot);
            slot.number += 1;
            slot.picture.width = width as u32;
            slot.picture.height = height as u32;
            slot.picture.stride = stride;
            slot.picture.data.clear();
            slot.picture.data.extend_from_slice(std::slice::from_raw_parts(base.cast::<u8>(), stride * height));
        }
        CVPixelBufferUnlockBaseAddress(&picture, CVPixelBufferLockFlags::ReadOnly);
    }
}

struct Capture {
    display: u32,
    size: (u32, u32),
    slot: Shared,
    stream: Retained<SCStream>,
    _receiver: Retained<Receiver>,
    _queue: DispatchRetained<DispatchQueue>,
}

impl Capture {
    fn start(display: u32, size: (u32, u32)) -> Result<Self> {
        let content = content()?;
        // SAFETY: plain messages to live objects, with arguments of the types their headers give.
        unsafe {
            let shown = content.displays().iter().find(|shown| shown.displayID() == display);
            let shown = shown.ok_or_else(|| anyhow!("that display is not connected any more"))?;
            let filter = SCContentFilter::initWithDisplay_excludingWindows(SCContentFilter::alloc(), &shown, &NSArray::new());
            let look = SCStreamConfiguration::new();
            look.setWidth(size.0 as usize);
            look.setHeight(size.1 as usize);
            look.setPixelFormat(kCVPixelFormatType_32BGRA);
            look.setMinimumFrameInterval(CMTime::new(1, 30));
            look.setQueueDepth(3);
            // The viewer draws the pointer itself, where its person's hand is.
            look.setShowsCursor(false);
            let slot = Shared::default();
            let receiver = Receiver::new(slot.clone());
            let stream = SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &look,
                Some(ProtocolObject::from_ref(&*receiver)),
            );
            let queue = DispatchQueue::new("koko.screen", None);
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    ProtocolObject::from_ref(&*receiver),
                    SCStreamOutputType::Screen,
                    Some(&queue),
                )
                .map_err(|error| anyhow!("read the screen: {}", error.localizedDescription()))?;
            let (sender, started) = sync_channel(1);
            let done = RcBlock::new(move |error: *mut NSError| {
                let _ = sender.try_send(error.as_ref().map(|error| error.localizedDescription().to_string()));
            });
            stream.startCaptureWithCompletionHandler(Some(&done));
            if let Some(error) = started.recv_timeout(ANSWER).context("macOS did not start showing the screen")? {
                bail!("read the screen: {error}");
            }
            Ok(Self { display, size, slot, stream, _receiver: receiver, _queue: queue })
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        // SAFETY: a plain message to a live stream; it keeps itself alive until it has stopped.
        unsafe { self.stream.stopCaptureWithCompletionHandler(None) };
    }
}

/// What there is to show, from ScreenCaptureKit.
fn content() -> Result<Retained<SCShareableContent>> {
    let (sender, found) = sync_channel(1);
    let done = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
        // SAFETY: ScreenCaptureKit hands over live objects or null; retaining keeps the content past this call.
        let found = unsafe {
            Retained::retain(content).map(Moved).ok_or_else(|| {
                error.as_ref().map_or_else(|| "macOS did not say why".into(), |error| error.localizedDescription().to_string())
            })
        };
        let _ = sender.try_send(found);
    });
    // SAFETY: the block takes the arguments the header gives, and is copied by the callee.
    unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&done) };
    match found.recv_timeout(ANSWER).context("macOS did not say what is on the screen")? {
        Ok(content) => Ok(content.0),
        Err(error) => bail!("read the screen: {error}"),
    }
}

/// An object handed from ScreenCaptureKit's queue to ours.
struct Moved(Retained<SCShareableContent>);

// SAFETY: the object never changes after it is made, and only the receiving thread has it afterwards.
unsafe impl Send for Moved {}

pub(crate) struct Mac {
    displays: Vec<Display>,
    capture: Option<Capture>,
    /// The picture being looked at, swapped with the slot's.
    pixels: Pixel,
    seen: u64,
    locked: bool,
    lock_seen: Option<Instant>,
    source: Option<CFRetained<CGEventSource>>,
    /// The button that is down, and which click of a series it is: moves in between are drags.
    down: Option<(ScreenButton, u8)>,
    keys: Keys,
    keys_seen: Option<Instant>,
    _awake: Awake,
}

impl Mac {
    fn display(&self, id: u32) -> Result<&Display> {
        self.displays.iter().find(|known| known.shown.id == id).ok_or_else(|| anyhow!("that display is not connected any more"))
    }

    fn point(&self, display: u32, x: f64, y: f64) -> Result<CGPoint> {
        let bounds = self.display(display)?.bounds;
        // The last point of a display, not the first of the next.
        let along = |start: f64, length: f64, share: f64| start + (share.clamp(0.0, 1.0) * length).min(length - 0.5);
        Ok(CGPoint { x: along(bounds.origin.x, bounds.size.width, x), y: along(bounds.origin.y, bounds.size.height, y) })
    }

    fn locked(&mut self) -> bool {
        if self.lock_seen.is_none_or(|at| at.elapsed() >= LOCK_EVERY) {
            self.lock_seen = Some(Instant::now());
            self.locked = session_is_away();
        }
        self.locked
    }

    fn mouse(&self, kind: CGEventType, at: CGPoint, button: ScreenButton, count: u8, modifiers: &[ScreenModifier]) -> Result<()> {
        let number = match button {
            ScreenButton::Left => CGMouseButton::Left,
            ScreenButton::Right => CGMouseButton::Right,
            ScreenButton::Middle => CGMouseButton::Center,
        };
        let event =
            CGEvent::new_mouse_event(self.source.as_deref(), kind, at, number).ok_or_else(|| anyhow!("macOS took no mouse event"))?;
        CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, i64::from(count));
        CGEvent::set_flags(Some(&event), flags(modifiers));
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        Ok(())
    }

    fn key(&self, code: u16, down: bool, flags: CGEventFlags) -> Result<()> {
        let event = CGEvent::new_keyboard_event(self.source.as_deref(), code, down).ok_or_else(|| anyhow!("macOS took no key"))?;
        CGEvent::set_flags(Some(&event), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        Ok(())
    }

    /// Press and let go of a key, with the modifiers' own keys around it: menus and the app switcher watch those.
    fn tap(&self, code: u16, modifiers: &[ScreenModifier]) -> Result<()> {
        let mut held = CGEventFlags::empty();
        for modifier in modifiers {
            held |= flags(&[*modifier]);
            self.key(modifier_code(*modifier), true, held)?;
        }
        let extra = if (0x7b..=0x7e).contains(&code) {
            CGEventFlags::MaskNumericPad | CGEventFlags::MaskSecondaryFn
        } else {
            CGEventFlags::empty()
        };
        let pressed = self.key(code, true, held | extra).and_then(|()| self.key(code, false, held | extra));
        for modifier in modifiers.iter().rev() {
            held -= flags(&[*modifier]);
            self.key(modifier_code(*modifier), false, held)?;
        }
        pressed
    }

    fn type_text(&self, text: &str) -> Result<()> {
        let mut units: Vec<u16> = Vec::new();
        for c in text.chars() {
            let key = match c {
                '\n' => Some(0x24),
                '\t' => Some(0x30),
                c if c.is_control() => continue,
                _ => None,
            };
            if key.is_some() || units.len() + c.len_utf16() > TYPED_AT_ONCE {
                self.type_units(&units)?;
                units.clear();
            }
            match key {
                Some(code) => self.tap(code, &[])?,
                None => units.extend_from_slice(c.encode_utf16(&mut [0; 2])),
            }
        }
        self.type_units(&units)
    }

    fn type_units(&self, units: &[u16]) -> Result<()> {
        if units.is_empty() {
            return Ok(());
        }
        for down in [true, false] {
            let event = CGEvent::new_keyboard_event(self.source.as_deref(), 0, down).ok_or_else(|| anyhow!("macOS took no key"))?;
            // Caps Lock and held keys do not change what is typed.
            CGEvent::set_flags(Some(&event), CGEventFlags::empty());
            // SAFETY: the length is the slice's own; the event copies it.
            unsafe { CGEvent::keyboard_set_unicode_string(Some(&event), units.len() as _, units.as_ptr()) };
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        }
        Ok(())
    }

    fn press_key(&mut self, name: &str, modifiers: &[ScreenModifier]) -> Result<()> {
        if let Some(code) = named_key(name) {
            return self.tap(code, modifiers);
        }
        let mut characters = name.chars();
        let (Some(c), None) = (characters.next(), characters.next()) else { bail!("this Mac has no such key") };
        if self.keys_seen.is_none_or(|at| at.elapsed() >= LAYOUT_EVERY) {
            self.keys_seen = Some(Instant::now());
            if let Some(keys) = Keys::read() {
                self.keys = keys;
            }
        }
        match self.keys.find(c) {
            Some((code, shift)) => {
                let mut held = modifiers.to_vec();
                if shift && !held.contains(&ScreenModifier::Shift) {
                    held.push(ScreenModifier::Shift);
                }
                self.tap(code, &held)
            }
            None if modifiers.iter().all(|modifier| *modifier == ScreenModifier::Shift) => self.type_text(name),
            None => bail!("this Mac's keyboard layout has no such key"),
        }
    }
}

impl Screen for Mac {
    fn displays(&mut self) -> Result<Vec<ScreenDisplay>> {
        self.displays = displays();
        if self.displays.is_empty() {
            bail!("no display is connected");
        }
        Ok(self.displays.iter().map(|display| display.shown.clone()).collect())
    }

    fn look(&mut self, display: u32, room: (u32, u32), fresh: bool) -> Result<Look<'_>> {
        if self.locked() {
            self.capture = None;
            return Ok(Look::Covered);
        }
        let shown = &self.display(display)?.shown;
        // The system scales the picture on the graphics chip.
        let size = sent_size((shown.width, shown.height), room);
        if self.capture.as_ref().is_none_or(|capture| capture.display != display || capture.size != size) {
            self.capture = None;
            self.seen = 0;
            self.pixels = Pixel::default();
            self.capture = Some(Capture::start(display, size)?);
        }
        let Some(capture) = &self.capture else { bail!("the screen is not being read") };
        let mut slot = open_slot(&capture.slot);
        if let Some(why) = slot.ended.take() {
            drop(slot);
            self.capture = None;
            // Another resolution or a display that went away ends the stream; a new one takes over.
            self.displays()?;
            bail!("macOS stopped showing the screen: {why}");
        }
        let new = slot.number != self.seen;
        if new {
            self.seen = slot.number;
            std::mem::swap(&mut slot.picture, &mut self.pixels);
        }
        drop(slot);
        if self.pixels.data.is_empty() || !(new || fresh) {
            return Ok(Look::Same);
        }
        let Pixel { width, height, stride, data } = &self.pixels;
        Ok(Look::Picture(Pixels { width: *width, height: *height, stride: *stride, data }))
    }

    fn pointer(&mut self, display: u32) -> Option<ScreenPointer> {
        let bounds = self.display(display).ok()?.bounds;
        let at = CGEvent::location(Some(&*CGEvent::new(None)?));
        Some(ScreenPointer {
            x: (at.x - bounds.origin.x) / bounds.size.width,
            y: (at.y - bounds.origin.y) / bounds.size.height,
            shape: pointer_shape(),
        })
    }

    fn act(&mut self, display: u32, event: &ScreenInput) -> Result<()> {
        // A button that is down may still come up.
        if self.locked() && !matches!(event, ScreenInput::Release { .. }) {
            bail!("this Mac is locked");
        }
        match event {
            ScreenInput::Move { x, y } => {
                let at = self.point(display, *x, *y)?;
                match self.down {
                    None => self.mouse(CGEventType::MouseMoved, at, ScreenButton::Left, 0, &[]),
                    Some((button, count)) => self.mouse(drag_kind(button), at, button, count, &[]),
                }
            }
            ScreenInput::Press { x, y, button, count, modifiers } => {
                let at = self.point(display, *x, *y)?;
                let count = (*count).clamp(1, 3);
                self.down = Some((*button, count));
                self.mouse(press_kind(*button), at, *button, count, modifiers)
            }
            ScreenInput::Release { x, y, button } => {
                let at = self.point(display, *x, *y)?;
                let count = self.down.take().map_or(1, |(_, count)| count);
                self.mouse(release_kind(*button), at, *button, count, &[])
            }
            ScreenInput::Wheel { x, y, dx, dy, modifiers } => {
                let display = self.display(display)?;
                // From the display's pixels to points.
                let scale = display.bounds.size.width / f64::from(display.shown.width.max(1));
                let along = |turned: f64| if turned.is_finite() { (-turned * scale).clamp(-4000.0, 4000.0).round() as c_int } else { 0 };
                let at = self.point(display.shown.id, *x, *y)?;
                let event =
                    CGEvent::new_scroll_wheel_event2(self.source.as_deref(), CGScrollEventUnit::Pixel, 2, along(*dy), along(*dx), 0)
                        .ok_or_else(|| anyhow!("macOS took no scrolling"))?;
                CGEvent::set_location(Some(&event), at);
                CGEvent::set_flags(Some(&event), flags(modifiers));
                CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
                Ok(())
            }
            ScreenInput::Key { key, modifiers } => self.press_key(key, modifiers),
            ScreenInput::Text { text } => self.type_text(text),
        }
    }
}

/// Whether the lock screen is up, or another person's desktop.
fn session_is_away() -> bool {
    let Some(session) = CGSessionCopyCurrentDictionary() else { return true };
    // SAFETY: the session's dictionary has text for keys and plain values, as its header says.
    let session: &CFDictionary<CFString, CFType> = unsafe { session.cast_unchecked() };
    let says = |name: &str| {
        let value = session.get(&CFString::from_str(name))?;
        value
            .downcast_ref::<CFBoolean>()
            .map(CFBoolean::as_bool)
            .or_else(|| value.downcast_ref::<CFNumber>()?.as_i32().map(|number| number != 0))
    };
    says("CGSSessionScreenIsLocked").unwrap_or(false) || !says("kCGSSessionOnConsoleKey").unwrap_or(true)
}

/// The system does not name its pointers: this one is told by its size and the place in it that points.
fn pointer_shape() -> ScreenPointerShape {
    static KNOWN: OnceLock<Vec<([i32; 4], ScreenPointerShape)>> = OnceLock::new();
    let look = |cursor: &NSCursor| {
        let (spot, size) = (cursor.hotSpot(), cursor.image().size());
        [spot.x as i32, spot.y as i32, size.width as i32, size.height as i32]
    };
    #[allow(deprecated, reason = "the way ScreenCaptureKit offers draws the pointer into the picture, a picture too late")]
    let Some(now) = NSCursor::currentSystemCursor() else { return ScreenPointerShape::Arrow };
    let known = KNOWN.get_or_init(|| {
        #[allow(deprecated, reason = "the ones that replace these need a newer macOS")]
        let cursors = [
            (NSCursor::arrowCursor(), ScreenPointerShape::Arrow),
            (NSCursor::IBeamCursor(), ScreenPointerShape::Text),
            (NSCursor::pointingHandCursor(), ScreenPointerShape::Hand),
            (NSCursor::crosshairCursor(), ScreenPointerShape::Cross),
            (NSCursor::closedHandCursor(), ScreenPointerShape::Move),
            (NSCursor::openHandCursor(), ScreenPointerShape::Move),
            (NSCursor::resizeLeftRightCursor(), ScreenPointerShape::ResizeLeftRight),
            (NSCursor::resizeUpDownCursor(), ScreenPointerShape::ResizeUpDown),
            (NSCursor::operationNotAllowedCursor(), ScreenPointerShape::Blocked),
        ];
        cursors.iter().map(|(cursor, shape)| (look(cursor), *shape)).collect()
    });
    let now = look(&now);
    known.iter().find(|(known, _)| *known == now).map_or(ScreenPointerShape::Other, |(_, shape)| *shape)
}

fn press_kind(button: ScreenButton) -> CGEventType {
    match button {
        ScreenButton::Left => CGEventType::LeftMouseDown,
        ScreenButton::Right => CGEventType::RightMouseDown,
        ScreenButton::Middle => CGEventType::OtherMouseDown,
    }
}

fn release_kind(button: ScreenButton) -> CGEventType {
    match button {
        ScreenButton::Left => CGEventType::LeftMouseUp,
        ScreenButton::Right => CGEventType::RightMouseUp,
        ScreenButton::Middle => CGEventType::OtherMouseUp,
    }
}

fn drag_kind(button: ScreenButton) -> CGEventType {
    match button {
        ScreenButton::Left => CGEventType::LeftMouseDragged,
        ScreenButton::Right => CGEventType::RightMouseDragged,
        ScreenButton::Middle => CGEventType::OtherMouseDragged,
    }
}

fn flags(modifiers: &[ScreenModifier]) -> CGEventFlags {
    modifiers.iter().fold(CGEventFlags::empty(), |flags, modifier| {
        flags
            | match modifier {
                ScreenModifier::Ctrl => CGEventFlags::MaskControl,
                ScreenModifier::Alt => CGEventFlags::MaskAlternate,
                ScreenModifier::Shift => CGEventFlags::MaskShift,
                ScreenModifier::Meta => CGEventFlags::MaskCommand,
            }
    })
}

fn modifier_code(modifier: ScreenModifier) -> u16 {
    match modifier {
        ScreenModifier::Ctrl => 0x3b,
        ScreenModifier::Alt => 0x3a,
        ScreenModifier::Shift => 0x38,
        ScreenModifier::Meta => 0x37,
    }
}

/// Keys that are in the same place on every keyboard.
fn named_key(name: &str) -> Option<u16> {
    Some(match name {
        "enter" => 0x24,
        "tab" => 0x30,
        "space" => 0x31,
        "backspace" => 0x33,
        "escape" => 0x35,
        "meta" => 0x37,
        // A Mac keyboard has Help there.
        "insert" => 0x72,
        "home" => 0x73,
        "pageup" => 0x74,
        "delete" => 0x75,
        "end" => 0x77,
        "pagedown" => 0x79,
        "left" => 0x7b,
        "right" => 0x7c,
        "down" => 0x7d,
        "up" => 0x7e,
        "f1" => 0x7a,
        "f2" => 0x78,
        "f3" => 0x63,
        "f4" => 0x76,
        "f5" => 0x60,
        "f6" => 0x61,
        "f7" => 0x62,
        "f8" => 0x64,
        "f9" => 0x65,
        "f10" => 0x6d,
        "f11" => 0x67,
        "f12" => 0x6f,
        "f13" => 0x69,
        "f14" => 0x6b,
        "f15" => 0x71,
        "f16" => 0x6a,
        "f17" => 0x40,
        "f18" => 0x4f,
        "f19" => 0x50,
        "f20" => 0x5a,
        _ => return None,
    })
}

// ---- the keyboard layout ----

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    static kTISPropertyUnicodeKeyLayoutData: &'static CFString;
    fn TISCopyCurrentKeyboardLayoutInputSource() -> *mut c_void;
    fn TISGetInputSourceProperty(source: *mut c_void, key: &CFString) -> *const CFData;
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(
        layout: *const c_void,
        code: u16,
        action: u16,
        modifiers: u32,
        keyboard: u32,
        options: u32,
        dead: *mut u32,
        room: usize,
        length: *mut usize,
        units: *mut u16,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(object: *const c_void);
}

/// Which key gives which character, without and with Shift.
#[derive(Default)]
struct Keys(HashMap<char, (u16, bool)>);

impl Keys {
    fn find(&self, c: char) -> Option<(u16, bool)> {
        self.0.get(&c).copied()
    }

    /// The layout in use. macOS answers this on the main thread only.
    fn read() -> Option<Self> {
        let mut found = HashMap::new();
        let mut read = || {
            // SAFETY: on the main thread. The source is released after its last use; the layout data belongs to it. The
            // out-pointers outlive each call, which writes at most the four units there is room for.
            unsafe {
                let source = TISCopyCurrentKeyboardLayoutInputSource();
                if source.is_null() {
                    return;
                }
                if let Some(layout) = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData).as_ref() {
                    // The letters come first: a keypad's digits would take the place of the ones above them.
                    for (shift, code) in [false, true].into_iter().flat_map(|shift| (0..0x32u16).map(move |code| (shift, code))) {
                        let (mut dead, mut length, mut units) = (0, 0, [0u16; 4]);
                        // Shift is bit 1 of the modifiers' high byte; option 1 gives a dead key's own mark.
                        let modifiers = if shift { 2 } else { 0 };
                        let layout = layout.byte_ptr().cast();
                        let status = UCKeyTranslate(
                            layout,
                            code,
                            3,
                            modifiers,
                            u32::from(LMGetKbdType()),
                            1,
                            &mut dead,
                            4,
                            &mut length,
                            units.as_mut_ptr(),
                        );
                        let mut characters = char::decode_utf16(units[..length.min(4)].iter().copied());
                        if let (0, Some(Ok(c)), None) = (status, characters.next(), characters.next())
                            && !c.is_control()
                        {
                            found.entry(c).or_insert((code, shift));
                        }
                    }
                }
                CFRelease(source);
            }
        };
        if MainThreadMarker::new().is_some() {
            read()
        } else {
            DispatchQueue::main().exec_sync(&mut read)
        }
        (!found.is_empty()).then_some(Self(found))
    }
}

// ---- the notice ----

struct Notice {
    stop_at: Area,
    scale: f64,
    stop: Stop,
    on_stop: std::cell::Cell<bool>,
}

define_class!(
    // SAFETY: NSView may be subclassed on the main thread, and this one has no Drop.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "KokoRemoteControlNotice"]
    #[ivars = Notice]
    struct NoticeView;

    impl NoticeView {
        // The first click counts, though another app is in front.
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
            true
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            self.ivars().on_stop.set(self.is_on_stop(event));
            if !self.ivars().on_stop.get()
                && let Some(window) = self.window()
            {
                window.performWindowDragWithEvent(event);
            }
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            if self.ivars().on_stop.replace(false) && self.is_on_stop(event) {
                if let Some(window) = self.window() {
                    window.orderOut(None);
                }
                self.ivars().stop.press();
            }
        }
    }
);

impl NoticeView {
    fn is_on_stop(&self, event: &NSEvent) -> bool {
        let at = self.convertPoint_fromView(event.locationInWindow(), None);
        // The picture starts at the top, the view at the bottom.
        let (x, y) = (at.x * self.ivars().scale, (self.bounds().size.height - at.y) * self.ivars().scale);
        self.ivars().stop_at.holds(x as i32, y as i32)
    }
}

/// Show the notice for as long as the process lives, and start the work once it is up.
pub(crate) fn with_notice(name: &str, control: bool, stop: Stop, work: impl FnOnce()) -> Result<()> {
    let main = MainThreadMarker::new().ok_or_else(|| anyhow!("the notice needs the main thread"))?;
    let app = NSApplication::sharedApplication(main);
    // No Dock icon and no menu bar.
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    let screen = NSScreen::screens(main).firstObject().ok_or_else(|| anyhow!("this Mac has no screen"))?;
    let scale = screen.backingScaleFactor().clamp(1.0, 4.0);
    let badge = badge::draw(name, control, scale as f32)?;
    let size = NSSize { width: f64::from(badge.width) / scale, height: f64::from(badge.height) / scale };
    // Without the menu bar and the Dock. Counted from the bottom, unlike everywhere else.
    let free = screen.visibleFrame();
    let origin = NSPoint { x: free.origin.x + (free.size.width - size.width) / 2.0, y: free.origin.y + f64::from(badge::MARGIN) };
    let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
    let window = NSPanel::initWithContentRect_styleMask_backing_defer(
        NSPanel::alloc(main),
        NSRect { origin, size },
        style,
        NSBackingStoreType::Buffered,
        false,
    );
    // SAFETY: the window is kept in `window` until the process ends, so AppKit must not release it on close too.
    unsafe { window.setReleasedWhenClosed(false) };
    window.setOpaque(false);
    window.setBackgroundColor(Some(&NSColor::clearColor()));
    window.setHasShadow(true);
    window.setHidesOnDeactivate(false);
    window.setCanHide(false);
    // Above every window, the menu bar and full screen apps, on every space.
    window.setLevel(objc2_app_kit::NSScreenSaverWindowLevel);
    window.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    let notice = Notice { stop_at: badge.stop, scale, stop, on_stop: std::cell::Cell::new(false) };
    let view = NoticeView::alloc(main).set_ivars(notice);
    let frame = NSRect { origin: NSPoint { x: 0.0, y: 0.0 }, size };
    // SAFETY: NSView's designated initializer.
    let view: Retained<NoticeView> = unsafe { msg_send![super(view), initWithFrame: frame] };
    let image = NSImage::initWithCGImage_size(NSImage::alloc(), &*image(&badge)?, size);
    view.setWantsLayer(true);
    let layer = view.layer().ok_or_else(|| anyhow!("the notice has no layer"))?;
    // SAFETY: an NSImage is one of the things a layer shows.
    unsafe { layer.setContents(Some(&image)) };
    window.setContentView(Some(&view));
    window.orderFrontRegardless();
    window.displayIfNeeded();
    if !window.isVisible() {
        bail!("macOS did not show the notice");
    }
    work();
    app.run();
    Ok(())
}

fn image(badge: &Badge) -> Result<CFRetained<CGImage>> {
    let (width, height) = (badge.width as usize, badge.height as usize);
    let data = CFData::from_bytes(&badge.pixels);
    let provider = CGDataProvider::with_cf_data(Some(&data)).context("draw the notice")?;
    let colors = CGColorSpace::new_device_rgb();
    // Blue first, alpha last, colors already multiplied by it.
    let layout = CGBitmapInfo(CGImageAlphaInfo::PremultipliedFirst.0 | CGImageByteOrderInfo::Order32Little.0);
    // SAFETY: the data holds `height` rows of `width` four-byte pixels, and no decode array is given.
    unsafe {
        CGImage::new(
            width,
            height,
            8,
            32,
            width * 4,
            colors.as_deref(),
            layout,
            Some(&provider),
            std::ptr::null(),
            true,
            CGColorRenderingIntent::RenderingIntentDefault,
        )
    }
    .context("draw the notice")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_have_mac_codes() {
        assert_eq!(named_key("enter"), Some(0x24));
        assert_eq!(named_key("f1"), Some(0x7a));
        assert_eq!(named_key("f21"), None);
        assert_eq!(named_key("a"), None);
        assert_eq!(modifier_code(ScreenModifier::Meta), 0x37);
        assert_eq!(flags(&[ScreenModifier::Meta, ScreenModifier::Shift]), CGEventFlags::MaskCommand | CGEventFlags::MaskShift);
    }

    #[test]
    fn the_notice_becomes_a_picture() {
        let badge = badge::draw("Mac", true, 2.0).unwrap();
        let picture = image(&badge).unwrap();
        assert_eq!((CGImage::width(Some(&picture)), CGImage::height(Some(&picture))), (badge.width as usize, badge.height as usize));
    }
}
