//! Windows: Desktop Duplication for pictures, with plain GDI where it is not to be had, and `SendInput` for mouse and
//! keys.
//!
//! Windows shows its lock screen and permission prompts on a desktop of their own that no ordinary program can read or
//! click. While one is up the viewer is told so.

use std::cell::RefCell;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use koko_protocol::methods::ComputerPermission;
use koko_protocol::{ScreenButton, ScreenDisplay, ScreenInput, ScreenModifier, ScreenPointer, ScreenPointerShape};
use windows::Win32::Foundation::{COLORREF, CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1,
    IDXGIOutputDuplication,
};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, BitBlt, CAPTUREBLT, CreateCompatibleDC,
    CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC, GetMonitorInfoW, HBITMAP, HDC, HGDIOBJ, HMONITOR,
    MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MONITORINFOEXW, MonitorFromPoint, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::Security::TOKEN_QUERY;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Power::{ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{GetCurrentProcessId, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyboardLayout, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MapVirtualKeyExW, ReleaseCapture, SendInput, SetCapture, VIRTUAL_KEY, VK_BACK,
    VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_HOME, VK_INSERT, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN,
    VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP, VkKeyScanExW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, CreateWindowExW, DefWindowProcW, DispatchMessageW, GetCursorInfo, GetCursorPos, GetForegroundWindow,
    GetMessageW, GetSystemMetrics, GetWindowRect, GetWindowThreadProcessId, HCURSOR, HWND_TOPMOST, IDC_APPSTARTING, IDC_ARROW, IDC_CROSS,
    IDC_HAND, IDC_IBEAM, IDC_NO, IDC_SIZEALL, IDC_SIZENS, IDC_SIZEWE, IDC_WAIT, LoadCursorW, MONITORINFOF_PRIMARY, MSG, RegisterClassW,
    SM_CMONITORS, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_HIDE, SW_SHOWNOACTIVATE, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SetTimer, SetWindowPos, ShowWindow, ULW_ALPHA, UpdateLayeredWindow, WM_DISPLAYCHANGE, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows::core::{Interface as _, w};

use crate::badge::{self, Area, Badge};
use crate::host::{Look, Screen};
use crate::picture::Pixels;
use crate::{Readiness, Stop};

/// Reading the screen through GDI costs the same whether it changed or not.
const GDI_RHYTHM: Duration = Duration::from_millis(66);
/// How long GDI does the work before Desktop Duplication is tried again.
const TRY_AGAIN: Duration = Duration::from_secs(10);
/// One notch of a mouse wheel, and the pixels of movement that make one.
const NOTCH: f64 = 120.0;
const NOTCH_PIXELS: f64 = 100.0;

pub(crate) fn readiness() -> Readiness {
    Readiness { unsupported: unsupported(), screen_recording: ComputerPermission::Granted, accessibility: ComputerPermission::Granted }
}

pub(crate) fn ask_permission() {}

fn unsupported() -> Option<String> {
    let mut session = 0;
    // SAFETY: `session` outlives the call.
    let known = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) }.is_ok();
    if known && session == 0 {
        // Services live in session 0, which has a desktop nobody sees.
        return Some("Koko runs as a Windows service here, which can't see the screen. Start it from the signed-in desktop.".into());
    }
    // SAFETY: no arguments to get wrong.
    (unsafe { GetSystemMetrics(SM_CMONITORS) } == 0).then(|| "This computer has no screen that Koko can show.".into())
}

pub(crate) fn open(_control: bool) -> Result<Win> {
    if let Some(reason) = unsupported() {
        bail!(reason);
    }
    let mut win =
        Win { displays: Vec::new(), capture: Capture::None, pixels: Vec::new(), gdi_until: None, shapes: shapes(), wheel: (0.0, 0.0) };
    win.displays()?;
    Ok(win)
}

struct Display {
    shown: ScreenDisplay,
    /// `\\.\DISPLAY1`, which Desktop Duplication knows it by too.
    device: [u16; 32],
    area: Area,
}

enum Capture {
    None,
    Duplication(u32, Duplication),
    Gdi(u32, Canvas),
}

pub(crate) struct Win {
    displays: Vec<Display>,
    capture: Capture,
    /// The display's last picture from Desktop Duplication.
    pixels: Vec<u8>,
    /// Desktop Duplication failed: GDI does it until then.
    gdi_until: Option<Instant>,
    shapes: Vec<(HCURSOR, ScreenPointerShape)>,
    wheel: (f64, f64),
}

impl Win {
    fn area(&self, display: u32) -> Result<Area> {
        self.display(display).map(|display| display.area)
    }

    fn display(&self, id: u32) -> Result<&Display> {
        self.displays.iter().find(|known| known.shown.id == id).ok_or_else(|| anyhow!("that display is not connected any more"))
    }

    /// Mouse events for the pointer at a share of a display.
    fn point(&self, display: u32, x: f64, y: f64) -> Result<INPUT> {
        let area = self.area(display)?;
        // SAFETY: no arguments to get wrong.
        let metric = |index| unsafe { GetSystemMetrics(index) };
        let along = |start: i32, length: i32, share: f64, all_start: i32, all: i32| {
            let at = start + ((share.clamp(0.0, 1.0) * length as f64) as i32).min(length - 1);
            // The middle of the pixel, in the 65536 steps Windows divides all displays into.
            ((f64::from(at - all_start) + 0.5) * 65_536.0 / f64::from(all.max(1))) as i32
        };
        let dx = along(area.x, area.width, x, metric(SM_XVIRTUALSCREEN), metric(SM_CXVIRTUALSCREEN));
        let dy = along(area.y, area.height, y, metric(SM_YVIRTUALSCREEN), metric(SM_CYVIRTUALSCREEN));
        Ok(mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy, 0))
    }

    /// Whole notches for so many pixels; the rest waits for the next turn.
    fn notches(left: &mut f64, turned: f64) -> i32 {
        if *left * turned < 0.0 {
            *left = 0.0;
        }
        *left += if turned.is_finite() { (turned / NOTCH_PIXELS * NOTCH).clamp(-20.0 * NOTCH, 20.0 * NOTCH) } else { 0.0 };
        // Programs take less than a notch for smooth scrolling, but not less than a few steps.
        let steps = (*left / 12.0) as i32 * 12;
        *left -= f64::from(steps);
        steps
    }

    fn duplicated(&mut self, display: u32, fresh: bool) -> Result<bool> {
        let known = self.display(display)?;
        if !matches!(&self.capture, Capture::Duplication(of, _) if *of == display) {
            // The old one first: Windows allows only so many at a time.
            let device = known.device;
            self.capture = Capture::None;
            self.pixels.clear();
            self.capture = Capture::Duplication(display, Duplication::of(&device)?);
        }
        let Capture::Duplication(_, duplication) = &mut self.capture else { bail!("the screen is not being read") };
        let changed = duplication.next(&mut self.pixels)?;
        Ok(changed || (fresh && !self.pixels.is_empty()))
    }
}

impl Screen for Win {
    fn displays(&mut self) -> Result<Vec<ScreenDisplay>> {
        let mut monitors: Vec<HMONITOR> = Vec::new();
        unsafe extern "system" fn found(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> windows::core::BOOL {
            // SAFETY: `list` is the vector handed to EnumDisplayMonitors below, which only calls this while it runs.
            unsafe { &mut *(list.0 as *mut Vec<HMONITOR>) }.push(monitor);
            true.into()
        }
        // SAFETY: `found` is only called during this call, on this thread, with the vector that outlives it.
        let listed = unsafe { EnumDisplayMonitors(None, None, Some(found), LPARAM(&raw mut monitors as isize)) };
        if !listed.as_bool() {
            bail!("list the displays");
        }
        self.displays.clear();
        for monitor in monitors {
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            // SAFETY: `info` is a MONITORINFOEXW and says so in `cbSize`.
            if !unsafe { GetMonitorInfoW(monitor, (&raw mut info).cast::<MONITORINFO>()) }.as_bool() {
                continue;
            }
            let area = area_of(info.monitorInfo.rcMonitor);
            // The number in the device's name: it stays when another display comes or goes.
            let id =
                wide(&info.szDevice).trim_start_matches(|c: char| !c.is_ascii_digit()).parse().unwrap_or(self.displays.len() as u32 + 1);
            if area.width < 1 || area.height < 1 || self.displays.iter().any(|known| known.shown.id == id) {
                continue;
            }
            let shown = ScreenDisplay {
                id,
                name: format!("Display {id}"),
                width: area.width as u32,
                height: area.height as u32,
                primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            };
            self.displays.push(Display { shown, device: info.szDevice, area });
        }
        if self.displays.is_empty() {
            bail!("no display is connected");
        }
        self.displays.sort_by_key(|display| display.shown.id);
        Ok(self.displays.iter().map(|display| display.shown.clone()).collect())
    }

    fn look(&mut self, display: u32, _room: (u32, u32), fresh: bool) -> Result<Look<'_>> {
        if covered() {
            self.capture = Capture::None;
            return Ok(Look::Covered);
        }
        if self.gdi_until.is_none_or(|until| Instant::now() >= until) {
            // Lost once is ordinary: another resolution, or a prompt that has gone again. A new one takes over.
            match self.duplicated(display, fresh).or_else(|_| {
                self.capture = Capture::None;
                self.duplicated(display, fresh)
            }) {
                Ok(false) => return Ok(Look::Same),
                Ok(true) => {
                    self.gdi_until = None;
                    let Capture::Duplication(_, duplication) = &self.capture else { return Ok(Look::Same) };
                    let (width, height) = duplication.size;
                    return Ok(Look::Picture(Pixels { width, height, stride: width as usize * 4, data: &self.pixels }));
                }
                // A turned display, a graphics driver without it, too many programs at once.
                Err(_) => {
                    self.capture = Capture::None;
                    self.gdi_until = Some(Instant::now() + TRY_AGAIN);
                    self.displays()?;
                }
            }
        }
        let area = self.area(display)?;
        let fits = matches!(&self.capture, Capture::Gdi(of, canvas) if *of == display && (canvas.width, canvas.height) == (area.width, area.height));
        if !fits {
            self.capture = Capture::Gdi(display, Canvas::new(area.width, area.height)?);
        }
        let Capture::Gdi(_, canvas) = &mut self.capture else { bail!("the screen is not being read") };
        canvas.read_screen(area)?;
        Ok(Look::Picture(Pixels {
            width: area.width as u32,
            height: area.height as u32,
            stride: area.width as usize * 4,
            data: canvas.pixels(),
        }))
    }

    fn pointer(&mut self, display: u32) -> Option<ScreenPointer> {
        let area = self.area(display).ok()?;
        let mut info = CURSORINFO { cbSize: size_of::<CURSORINFO>() as u32, ..Default::default() };
        // SAFETY: `info` says its size and outlives the call.
        unsafe { GetCursorInfo(&mut info) }.ok()?;
        let shape = if info.flags.0 & CURSOR_SHOWING.0 == 0 {
            ScreenPointerShape::Hidden
        } else {
            self.shapes.iter().find(|(known, _)| *known == info.hCursor).map_or(ScreenPointerShape::Other, |(_, shape)| *shape)
        };
        Some(ScreenPointer {
            x: f64::from(info.ptScreenPos.x - area.x) / f64::from(area.width),
            y: f64::from(info.ptScreenPos.y - area.y) / f64::from(area.height),
            shape,
        })
    }

    fn act(&mut self, display: u32, event: &ScreenInput) -> Result<()> {
        let mut inputs = Vec::new();
        match event {
            ScreenInput::Move { x, y } => inputs.push(self.point(display, *x, *y)?),
            ScreenInput::Press { x, y, button, modifiers, .. } => {
                inputs.push(self.point(display, *x, *y)?);
                held(&mut inputs, modifiers, |inputs| inputs.push(mouse(button_flags(*button).0, 0, 0, 0)));
            }
            ScreenInput::Release { x, y, button } => {
                inputs.push(self.point(display, *x, *y)?);
                inputs.push(mouse(button_flags(*button).1, 0, 0, 0));
            }
            ScreenInput::Wheel { x, y, dx, dy, modifiers } => {
                inputs.push(self.point(display, *x, *y)?);
                let across = Self::notches(&mut self.wheel.0, *dx);
                let down = Self::notches(&mut self.wheel.1, *dy);
                held(&mut inputs, modifiers, |inputs| {
                    if down != 0 {
                        // Windows counts away from the person as positive.
                        inputs.push(mouse(MOUSEEVENTF_WHEEL, 0, 0, -down));
                    }
                    if across != 0 {
                        inputs.push(mouse(MOUSEEVENTF_HWHEEL, 0, 0, across));
                    }
                });
            }
            ScreenInput::Key { key, modifiers } => {
                if key == "l" && modifiers[..] == [ScreenModifier::Meta] {
                    // Windows takes this one from a real keyboard only.
                    // SAFETY: no arguments to get wrong.
                    return unsafe { LockWorkStation() }.context("lock the screen");
                }
                press_key(&mut inputs, key, modifiers)?;
            }
            ScreenInput::Text { text } => type_text(&mut inputs, text),
        }
        send(&inputs)?;
        if !matches!(event, ScreenInput::Move { .. }) && front_is_out_of_reach() {
            bail!("the window in front runs as administrator, so Windows keeps Koko's mouse and keys from it");
        }
        Ok(())
    }

    fn rhythm(&self) -> Duration {
        if matches!(self.capture, Capture::Gdi(..)) { GDI_RHYTHM } else { Duration::ZERO }
    }
}

/// Whether the lock screen or a permission prompt is up instead of the person's desktop.
fn covered() -> bool {
    // SAFETY: the desktop handle is closed below; the name buffer outlives the call that fills it and its length is given
    // in bytes.
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return true };
        let mut name = [0u16; 64];
        let bytes = size_of_val(&name) as u32;
        let named = GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, Some(name.as_mut_ptr().cast()), bytes, None);
        let _ = CloseDesktop(desktop);
        named.is_ok() && !wide(&name).eq_ignore_ascii_case("default")
    }
}

/// Windows drops input for a window of a program with more rights, without a word to the sender.
fn front_is_out_of_reach() -> bool {
    // SAFETY: every handle opened here is closed here; the out-pointers outlive their calls.
    unsafe {
        let mut id = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut id));
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id) else { return false };
        let mut token = Default::default();
        let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token);
        let _ = CloseHandle(process);
        match opened {
            Ok(()) => {
                let _ = CloseHandle(token);
                false
            }
            // Only a program with more rights keeps its token from us.
            Err(error) => error.code() == windows::Win32::Foundation::E_ACCESSDENIED,
        }
    }
}

fn area_of(rect: RECT) -> Area {
    Area { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top }
}

fn wide(text: &[u16]) -> String {
    String::from_utf16_lossy(&text[..text.iter().position(|unit| *unit == 0).unwrap_or(text.len())])
}

// ---- pictures ----

struct Duplication {
    context: ID3D11DeviceContext,
    output: IDXGIOutputDuplication,
    /// Where the graphics card puts the picture for us to read.
    staging: ID3D11Texture2D,
    size: (u32, u32),
}

impl Duplication {
    fn of(device: &[u16; 32]) -> Result<Self> {
        // SAFETY: COM calls on interfaces that live to the end of this function; every out-pointer outlives its call.
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            let (adapter, output) = find_output(&factory, device)?;
            let (mut card, mut context) = (None, None);
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut card),
                None,
                Some(&mut context),
            )?;
            let card: ID3D11Device = card.ok_or_else(|| anyhow!("the graphics card gave no device"))?;
            let context = context.ok_or_else(|| anyhow!("the graphics card gave no context"))?;
            let output = output.DuplicateOutput(&card)?;
            let desc = output.GetDesc();
            // A turned display comes unturned; GDI gives it the way it is seen.
            if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED {
                bail!("this display is turned");
            }
            let size = (desc.ModeDesc.Width, desc.ModeDesc.Height);
            let mut staging = None;
            let texture = D3D11_TEXTURE2D_DESC {
                Width: size.0,
                Height: size.1,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                ..Default::default()
            };
            card.CreateTexture2D(&texture, None, Some(&mut staging))?;
            Ok(Self { context, output, staging: staging.ok_or_else(|| anyhow!("the graphics card gave no memory"))?, size })
        }
    }

    /// Put the display's picture in `pixels` if it changed.
    fn next(&mut self, pixels: &mut Vec<u8>) -> Result<bool> {
        // SAFETY: COM calls on interfaces `self` holds; every out-pointer outlives its call. The frame is given back
        // before the next is asked for.
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            match self.output.AcquireNextFrame(0, &mut info, &mut resource) {
                Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(false),
                other => other?,
            }
            // Without a present time only the pointer moved.
            let changed = info.LastPresentTime != 0 || pixels.is_empty();
            let copied = if changed { self.copy(resource, pixels) } else { Ok(()) };
            self.output.ReleaseFrame()?;
            copied?;
            Ok(changed)
        }
    }

    unsafe fn copy(&self, resource: Option<windows::Win32::Graphics::Dxgi::IDXGIResource>, pixels: &mut Vec<u8>) -> Result<()> {
        let texture: ID3D11Texture2D = resource.ok_or_else(|| anyhow!("the display gave no picture"))?.cast()?;
        let (width, height) = (self.size.0 as usize, self.size.1 as usize);
        let all = D3D11_BOX { left: 0, top: 0, front: 0, right: self.size.0, bottom: self.size.1, back: 1 };
        // SAFETY: both textures live through the calls, and the box is the whole of both. While mapped, `pData` holds
        // `height` rows of `RowPitch >= width * 4` bytes, and only that much is read.
        unsafe {
            self.context.CopySubresourceRegion(&self.staging, 0, 0, 0, 0, &texture, 0, Some(&all));
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context.Map(&self.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let (row, pitch) = (width * 4, mapped.RowPitch as usize);
            pixels.resize(row * height, 0);
            for (line, to) in pixels.chunks_exact_mut(row).enumerate() {
                to.copy_from_slice(std::slice::from_raw_parts(mapped.pData.cast::<u8>().add(line * pitch), row));
            }
            self.context.Unmap(&self.staging, 0);
        }
        Ok(())
    }
}

/// # Safety
/// `factory` must be a live DXGI factory.
unsafe fn find_output(factory: &IDXGIFactory1, device: &[u16; 32]) -> Result<(IDXGIAdapter1, IDXGIOutput1)> {
    for at in 0.. {
        // SAFETY: plain COM calls on live interfaces; both lists end with an error.
        unsafe {
            let Ok(adapter) = factory.EnumAdapters1(at) else { break };
            for number in 0.. {
                let Ok(output) = adapter.EnumOutputs(number) else { break };
                if output.GetDesc()?.DeviceName == *device {
                    return Ok((adapter, output.cast()?));
                }
            }
        }
    }
    bail!("the graphics card does not know this display")
}

/// A bitmap in memory that GDI draws into and we read.
struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    before: HGDIOBJ,
    bits: *mut u8,
    width: i32,
    height: i32,
}

impl Canvas {
    fn new(width: i32, height: i32) -> Result<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // Top row first.
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: `info` describes a plain 32-bit bitmap; what is made here is freed in `Drop`, or below when it fails.
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                bail!("draw in memory");
            }
            let mut bits = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) if !bits.is_null() => bitmap,
                _ => {
                    let _ = DeleteDC(dc);
                    bail!("make room for a picture of the screen");
                }
            };
            let before = SelectObject(dc, bitmap.into());
            Ok(Self { dc, bitmap, before, bits: bits.cast(), width, height })
        }
    }

    fn read_screen(&mut self, area: Area) -> Result<()> {
        // SAFETY: the screen's device context is released below; `self.dc` holds a bitmap of `width` by `height`.
        unsafe {
            let screen = GetDC(None);
            let read = BitBlt(self.dc, 0, 0, self.width, self.height, Some(screen), area.x, area.y, SRCCOPY | CAPTUREBLT);
            ReleaseDC(None, screen);
            read.context("read the screen")
        }
    }

    fn pixels(&self) -> &[u8] {
        // SAFETY: the bitmap's own memory: `height` rows of `width` 32-bit pixels, alive as long as `self`. GDI wrote to
        // it from this thread and waits for nothing after BitBlt from the screen.
        unsafe { std::slice::from_raw_parts(self.bits, self.width as usize * self.height as usize * 4) }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        // SAFETY: made in `new`, freed once; the bitmap is taken out of the device context first.
        unsafe {
            SelectObject(self.dc, self.before);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

fn shapes() -> Vec<(HCURSOR, ScreenPointerShape)> {
    let known = [
        (IDC_ARROW, ScreenPointerShape::Arrow),
        (IDC_IBEAM, ScreenPointerShape::Text),
        (IDC_HAND, ScreenPointerShape::Hand),
        (IDC_CROSS, ScreenPointerShape::Cross),
        (IDC_SIZEALL, ScreenPointerShape::Move),
        (IDC_SIZEWE, ScreenPointerShape::ResizeLeftRight),
        (IDC_SIZENS, ScreenPointerShape::ResizeUpDown),
        (IDC_WAIT, ScreenPointerShape::Wait),
        (IDC_APPSTARTING, ScreenPointerShape::Wait),
        (IDC_NO, ScreenPointerShape::Blocked),
    ];
    // SAFETY: the system's own cursors, by their constant names; they are shared and never freed.
    known.into_iter().filter_map(|(name, shape)| Some((unsafe { LoadCursorW(None, name) }.ok()?, shape))).collect()
}

// ---- mouse and keys ----

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn button_flags(button: ScreenButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    // SAFETY: no arguments to get wrong. With the buttons swapped for a left-handed person, the left event is the right
    // click; what the viewer meant is what counts.
    let swapped = unsafe { GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_SWAPBUTTON) } != 0;
    match (button, swapped) {
        (ScreenButton::Left, false) | (ScreenButton::Right, true) => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        (ScreenButton::Right, false) | (ScreenButton::Left, true) => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        (ScreenButton::Middle, _) => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }
}

fn keyboard(key: VIRTUAL_KEY, code: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: key, wScan: code, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

/// The key going down or up. Programs that read the keyboard by position want its place too.
fn key(key: VIRTUAL_KEY, down: bool, layout: HKL) -> INPUT {
    // SAFETY: no pointers.
    let place = unsafe { MapVirtualKeyExW(u32::from(key.0), MAPVK_VK_TO_VSC, Some(layout)) } as u16;
    let mut flags = if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
    if [VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN, VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_INSERT, VK_DELETE, VK_LWIN].contains(&key) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    keyboard(key, place, flags)
}

fn modifier_key(modifier: ScreenModifier) -> VIRTUAL_KEY {
    match modifier {
        ScreenModifier::Ctrl => VK_CONTROL,
        ScreenModifier::Alt => VK_MENU,
        ScreenModifier::Shift => VK_SHIFT,
        ScreenModifier::Meta => VK_LWIN,
    }
}

/// Put modifiers around what `what` adds.
fn held(inputs: &mut Vec<INPUT>, modifiers: &[ScreenModifier], what: impl FnOnce(&mut Vec<INPUT>)) {
    let layout = layout();
    inputs.extend(modifiers.iter().map(|modifier| key(modifier_key(*modifier), true, layout)));
    what(inputs);
    inputs.extend(modifiers.iter().rev().map(|modifier| key(modifier_key(*modifier), false, layout)));
}

/// The layout of the window in front, which is the one that turns keys into letters.
fn layout() -> HKL {
    // SAFETY: no pointers; a missing window gives thread 0, which is this one.
    unsafe { GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None)) }
}

fn named_key(name: &str) -> Option<VIRTUAL_KEY> {
    Some(match name {
        "enter" => VK_RETURN,
        "tab" => VK_TAB,
        "escape" => VK_ESCAPE,
        "backspace" => VK_BACK,
        "delete" => VK_DELETE,
        "insert" => VK_INSERT,
        "space" => VK_SPACE,
        "left" => VK_LEFT,
        "up" => VK_UP,
        "right" => VK_RIGHT,
        "down" => VK_DOWN,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        "end" => VK_END,
        "home" => VK_HOME,
        "meta" => VK_LWIN,
        _ => {
            let number: u16 = name.strip_prefix('f')?.parse().ok()?;
            (1..=24).contains(&number).then_some(VIRTUAL_KEY(VK_F1.0 - 1 + number))?
        }
    })
}

fn press_key(inputs: &mut Vec<INPUT>, name: &str, modifiers: &[ScreenModifier]) -> Result<()> {
    let layout = layout();
    let mut modifiers = modifiers.to_vec();
    let mut characters = name.chars();
    let code = match (characters.next(), characters.next()) {
        (Some(c), None) if !c.is_control() => {
            let mut units = [0u16; 2];
            // SAFETY: no pointers.
            let found = match c.encode_utf16(&mut units) {
                [unit] => unsafe { VkKeyScanExW(*unit, layout) },
                _ => -1,
            };
            if found == -1 {
                // No key gives it: a shortcut with it cannot exist here, so what is left is the character.
                if modifiers.iter().any(|modifier| *modifier != ScreenModifier::Shift) {
                    bail!("this computer's keyboard layout has no such key");
                }
                type_text(inputs, name);
                return Ok(());
            }
            for (bit, modifier) in [(1, ScreenModifier::Shift), (2, ScreenModifier::Ctrl), (4, ScreenModifier::Alt)] {
                if (found >> 8) & bit != 0 && !modifiers.contains(&modifier) {
                    modifiers.push(modifier);
                }
            }
            VIRTUAL_KEY(found as u16 & 0xff)
        }
        _ => named_key(name).ok_or_else(|| anyhow!("this computer has no such key"))?,
    };
    held(inputs, &modifiers, |inputs| inputs.extend([key(code, true, layout), key(code, false, layout)]));
    Ok(())
}

fn type_text(inputs: &mut Vec<INPUT>, text: &str) {
    let layout = layout();
    let mut units = [0u16; 2];
    for c in text.chars() {
        let code = match c {
            '\n' => VK_RETURN,
            '\t' => VK_TAB,
            c if c.is_control() => continue,
            c => {
                let units = c.encode_utf16(&mut units);
                inputs.extend(units.iter().map(|unit| keyboard(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE)));
                inputs.extend(units.iter().map(|unit| keyboard(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)));
                continue;
            }
        };
        inputs.extend([key(code, true, layout), key(code, false, layout)]);
    }
}

fn send(inputs: &[INPUT]) -> Result<()> {
    if inputs.is_empty() {
        return Ok(());
    }
    // SAFETY: a slice of INPUT with the size of one.
    let taken = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if taken as usize != inputs.len() {
        bail!("Windows did not take the mouse and keys");
    }
    Ok(())
}

// ---- the notice ----

/// Again and again on top: another window that also insists on it can take turns, not win.
const RAISE_EVERY_MS: u32 = 500;

struct Notice {
    name: String,
    control: bool,
    badge: Badge,
    stop: Stop,
    /// Where the notice was taken hold of.
    held: Option<POINT>,
}

thread_local! {
    static NOTICE: RefCell<Option<Notice>> = const { RefCell::new(None) };
}

/// Show the notice for as long as the process lives, and start the work once it is up.
pub(crate) fn with_notice(name: &str, control: bool, stop: Stop, work: impl FnOnce()) -> Result<()> {
    if let Some(reason) = unsupported() {
        bail!(reason);
    }
    // SAFETY: plain calls; the class and window live until the process ends, and `procedure` has the signature Windows
    // calls it with. `message` outlives the calls that fill and read it.
    unsafe {
        // Every coordinate in real pixels, on every display.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let module = GetModuleHandleW(None)?;
        let class = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: module.into(),
            lpszClassName: w!("KokoRemoteControl"),
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 {
            return Err(windows::core::Error::from_win32()).context("show the notice on this screen");
        }
        let look = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let title = w!("Koko remote control");
        let window = CreateWindowExW(look, class.lpszClassName, title, WS_POPUP, 0, 0, 1, 1, None, None, Some(module.into()), None)
            .context("show the notice on this screen")?;
        let badge = badge::draw(name, control, 1.0)?;
        NOTICE.set(Some(Notice { name: name.to_owned(), control, badge, stop, held: None }));
        put(window).context("show the notice on this screen")?;
        let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
        SetTimer(Some(window), 1, RAISE_EVERY_MS, None);
        SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED);
        work();
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            DispatchMessageW(&message);
        }
    }
    Ok(())
}

/// Draw the notice for the main display and put it in its place there.
fn put(window: HWND) -> Result<()> {
    // SAFETY: the monitor handle is used at once; the out-pointers outlive their calls. `canvas` holds a bitmap of the
    // notice's size, which Windows copies before UpdateLayeredWindow returns.
    unsafe {
        let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            bail!("no display is connected");
        }
        let (mut dpi, mut same) = (96, 96);
        let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut same);
        let scale = (dpi as f32 / 96.0).clamp(1.0, 5.0);
        NOTICE.with_borrow_mut(|notice| {
            let notice = notice.as_mut().ok_or_else(|| anyhow!("there is no notice"))?;
            notice.badge = badge::draw(&notice.name, notice.control, scale)?;
            let badge = &notice.badge;
            let mut canvas = Canvas::new(badge.width, badge.height)?;
            canvas.pixels_mut().copy_from_slice(&badge.pixels);
            let (x, y) = badge::place(area_of(info.rcWork), badge, scale);
            let blend =
                BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
            let size = SIZE { cx: badge.width, cy: badge.height };
            let (at, from) = (POINT { x, y }, POINT::default());
            UpdateLayeredWindow(window, None, Some(&at), Some(&size), Some(canvas.dc), Some(&from), COLORREF(0), Some(&blend), ULW_ALPHA)?;
            Ok(())
        })
    }
}

impl Canvas {
    fn pixels_mut(&mut self) -> &mut [u8] {
        // SAFETY: as in `pixels`, and `&mut self` makes this the only one.
        unsafe { std::slice::from_raw_parts_mut(self.bits, self.width as usize * self.height as usize * 4) }
    }
}

unsafe extern "system" fn procedure(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let at = || POINT { x: i32::from(lparam.0 as i16), y: i32::from((lparam.0 >> 16) as i16) };
    let on_stop =
        |point: POINT| NOTICE.with_borrow(|notice| notice.as_ref().is_some_and(|notice| notice.badge.stop.holds(point.x, point.y)));
    let hold = |point: Option<POINT>| {
        NOTICE.with_borrow_mut(|notice| notice.as_mut().and_then(|notice| std::mem::replace(&mut notice.held, point)))
    };
    // SAFETY: calls on the window this procedure was called for, with out-pointers that outlive them.
    unsafe {
        match message {
            WM_LBUTTONDOWN => {
                hold(Some(at()));
                SetCapture(window);
            }
            WM_MOUSEMOVE => {
                let held = NOTICE.with_borrow(|notice| notice.as_ref().and_then(|notice| notice.held));
                if let Some(held) = held.filter(|held| !on_stop(*held)) {
                    let mut pointer = POINT::default();
                    if GetCursorPos(&mut pointer).is_ok() {
                        let _ = SetWindowPos(
                            window,
                            Some(HWND_TOPMOST),
                            pointer.x - held.x,
                            pointer.y - held.y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOACTIVATE,
                        );
                    }
                }
            }
            WM_LBUTTONUP => {
                let held = hold(None);
                let _ = ReleaseCapture();
                if held.is_some_and(on_stop) && on_stop(at()) {
                    let _ = ShowWindow(window, SW_HIDE);
                    if let Some(stop) = NOTICE.with_borrow(|notice| notice.as_ref().map(|notice| notice.stop.clone())) {
                        stop.press();
                    }
                }
            }
            WM_TIMER => {
                let _ = SetWindowPos(window, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                bring_back(window);
            }
            WM_DISPLAYCHANGE => {
                let _ = put(window);
            }
            _ => return DefWindowProcW(window, message, wparam, lparam),
        }
    }
    LRESULT(0)
}

/// Dragged off every display, the notice would be a way to hide who is connected.
fn bring_back(window: HWND) {
    let mut rect = RECT::default();
    // SAFETY: `rect` outlives the call; the monitor handle is only compared.
    let lost = unsafe {
        GetWindowRect(window, &mut rect).is_ok() && {
            let middle = POINT { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
            MonitorFromPoint(middle, windows::Win32::Graphics::Gdi::MONITOR_DEFAULTTONULL).is_invalid()
        }
    };
    if lost {
        let _ = put(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_have_windows_codes() {
        assert_eq!(named_key("f1"), Some(VK_F1));
        assert_eq!(named_key("f24"), Some(VIRTUAL_KEY(0x87)));
        assert_eq!(named_key("f25"), None);
        assert_eq!(named_key("enter"), Some(VK_RETURN));
        assert_eq!(named_key("nonsense"), None);
    }

    #[test]
    fn a_shortcut_goes_down_and_comes_up_in_turn() {
        let mut inputs = Vec::new();
        press_key(&mut inputs, "enter", &[ScreenModifier::Ctrl, ScreenModifier::Shift]).unwrap();
        let strokes: Vec<_> = inputs
            .iter()
            .map(|input| {
                // SAFETY: every one was made by `keyboard`.
                let stroke = unsafe { input.Anonymous.ki };
                (stroke.wVk, stroke.dwFlags.0 & KEYEVENTF_KEYUP.0 == 0)
            })
            .collect();
        let expected =
            [(VK_CONTROL, true), (VK_SHIFT, true), (VK_RETURN, true), (VK_RETURN, false), (VK_SHIFT, false), (VK_CONTROL, false)];
        assert_eq!(strokes, expected);
    }

    #[test]
    fn text_is_typed_whatever_the_layout() {
        let mut inputs = Vec::new();
        type_text(&mut inputs, "é🙂\r\n");
        // One unit, two units, and Enter once: each down and up.
        assert_eq!(inputs.len(), 2 + 4 + 2);
    }

    #[test]
    fn small_turns_of_the_wheel_add_up() {
        let mut left = 0.0;
        assert_eq!(Win::notches(&mut left, 5.0), 0);
        assert_eq!(Win::notches(&mut left, 5.0), 12);
        assert_eq!(Win::notches(&mut left, 100.0), 120);
        assert_eq!(Win::notches(&mut left, -100.0), -120);
        assert_eq!(Win::notches(&mut left, f64::NAN), 0);
    }
}
