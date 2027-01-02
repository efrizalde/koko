//! Remote control: seeing one computer's screen from another paired device, and using its mouse and keyboard.
//!
//! The computer being controlled decides. It is off until that computer's own desktop app turns it on, each device is
//! asked about there unless it was allowed for good there, a notice stays on that screen while someone is connected,
//! and Stop on that notice ends it. `AccessWrite` on the deciding methods keeps every paired device out of them; the
//! handlers also require the desktop app's own token.
//!
//! Pictures travel as JPEG tiles of what changed. A viewer asks for the next picture with the number of the last one it
//! has, and the answer is held until something changes, so a slow connection gets fewer pictures and never a backlog.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::methods::ComputerPermission;

/// Longest a [`ScreenFrameParams`] request is held while nothing changes.
pub const SCREEN_HOLD_MS: u64 = 8_000;
/// Most events one [`ScreenInputParams`] carries.
pub const MAX_SCREEN_INPUTS: usize = 128;
/// Longest text one [`ScreenInput::Text`] types.
pub const MAX_SCREEN_TEXT: usize = 4_096;
/// The side of a picture tile. Tiles sit on this grid from the top left; the last ones in a row or column are smaller.
pub const SCREEN_TILE: u32 = 192;

/// What the asking device may do right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenAccess {
    /// This is the computer itself.
    Own,
    /// It can connect without anyone answering.
    Allowed,
    /// Someone at the computer is asked first.
    Ask,
    /// It cannot connect; `ScreenStatus::reason` says why.
    Refused,
}

/// A device that asked for this computer's screen, as the computer's own settings list it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenDevice {
    pub id: String,
    pub name: String,
    /// It connects without being asked about.
    pub always: bool,
    pub last_at: chrono::DateTime<chrono::Utc>,
}

/// One finished connection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenVisit {
    pub name: String,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub ended_at: chrono::DateTime<chrono::Utc>,
    /// It could use the mouse and keyboard.
    pub control: bool,
    pub ended: ScreenEnd,
}

/// Why a connection ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenEnd {
    /// The device closed it.
    Left,
    /// Someone at the computer stopped it.
    Stopped,
    /// Someone at the computer said no.
    Denied,
    /// Nobody at the computer answered.
    Unanswered,
    /// The device was gone for too long.
    Lost,
    /// Nobody used the mouse or keyboard for a long time.
    Idle,
    /// Remote control was turned off, or the device lost its access.
    Revoked,
    /// The screen could not be read or shown.
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenState {
    /// Waiting for an answer at the computer.
    Asking,
    Live,
}

/// The connection there is now. A computer has one at a time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenSession {
    pub id: Uuid,
    /// The device's name.
    pub name: String,
    pub state: ScreenState,
    /// It can use the mouse and keyboard.
    pub control: bool,
    pub started_at: chrono::DateTime<chrono::Utc>,
    /// The device asking is the one that holds it.
    pub yours: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenStatus {
    /// This computer has a screen Koko can show.
    pub supported: bool,
    pub enabled: bool,
    pub access: ScreenAccess,
    /// Why this device cannot connect, or why this computer cannot be controlled, in one sentence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Devices may look, not touch.
    pub watch_only: bool,
    /// Devices reaching this computer through another one, or over a local network without encryption, may connect.
    pub open_routes: bool,
    /// macOS asks for these; elsewhere they are granted.
    pub screen_recording: ComputerPermission,
    pub accessibility: ComputerPermission,
    /// `macos`, `windows` or `linux`.
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<ScreenSession>,
    /// For the computer's own desktop app only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<ScreenDevice>,
    /// For the computer's own desktop app only, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub visits: Vec<ScreenVisit>,
}

/// Changes to what this computer allows. Left out means unchanged.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct ScreenAllowParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_routes: Option<bool>,
    /// Ask about this device again from now on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forget: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenAnswer {
    Once,
    /// Now, and from now on without asking.
    Always,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenAnswerParams {
    pub session_id: Uuid,
    pub answer: ScreenAnswer,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenSessionParams {
    pub session_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenDisplay {
    pub id: u32,
    pub name: String,
    /// In the display's own pixels.
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

/// How much to spend on pictures.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenQuality {
    /// Follows the connection.
    #[default]
    Auto,
    /// Full detail, however long it takes.
    Sharp,
    /// Small and few, for mobile data.
    Light,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenFrameParams {
    pub session_id: Uuid,
    /// The last picture this device has. Without it, or after another number, the whole screen is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<u64>,
    /// Without it, the display with the menu bar or taskbar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<u32>,
    /// The room there is for the picture, in the viewer's pixels. It is never enlarged to fill it.
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub quality: ScreenQuality,
}

/// One changed part of the picture.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenTile {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    /// Base64 JPEG.
    pub data: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenPointerShape {
    Arrow,
    Text,
    Hand,
    Cross,
    Move,
    ResizeLeftRight,
    ResizeUpDown,
    Wait,
    Blocked,
    /// The app under it hides the pointer.
    Hidden,
    /// A shape of the app's own.
    Other,
}

/// Where the pointer is on the picture's display, from 0 to 1 each way. Outside that range it is on another display.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenPointer {
    pub x: f64,
    pub y: f64,
    pub shape: ScreenPointerShape,
}

/// The picture's size and what changed in it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenPicture {
    pub seq: u64,
    pub display: u32,
    pub width: u32,
    pub height: u32,
    /// The tiles are the whole picture: drop what was there.
    pub whole: bool,
    pub tiles: Vec<ScreenTile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenFrameResult {
    /// Absent once the connection has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<ScreenState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended: Option<ScreenEnd>,
    pub control: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub displays: Vec<ScreenDisplay>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<ScreenPicture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer: Option<ScreenPointer>,
    /// The computer shows its lock or permission screen, which Koko can't see.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub covered: bool,
    /// What went wrong, in one sentence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenButton {
    #[default]
    Left,
    Middle,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenModifier {
    Ctrl,
    Alt,
    Shift,
    /// Command on a Mac, the Windows or Super key elsewhere.
    Meta,
}

/// One thing a person did. Places are on the display being shown, from 0 to 1 each way.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ScreenInput {
    Move {
        x: f64,
        y: f64,
    },
    Press {
        x: f64,
        y: f64,
        #[serde(default)]
        button: ScreenButton,
        /// 2 for the second press of a double click.
        #[serde(default = "one")]
        count: u8,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<ScreenModifier>,
    },
    Release {
        x: f64,
        y: f64,
        #[serde(default)]
        button: ScreenButton,
    },
    /// Positive scrolls down and right, in pixels of the picture's display. One notch of a mouse wheel is 100.
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<ScreenModifier>,
    },
    /// A whole key press, pressed and let go: a lost connection can leave no key held.
    Key {
        /// One lowercase character as its key is labelled, or a name: `enter`, `tab`, `escape`, `backspace`, `delete`,
        /// `insert`, `space`, `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `f1` to `f24`,
        /// `meta` for that key alone.
        key: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<ScreenModifier>,
    },
    /// Typed as it is, whatever the keyboard layout there.
    Text {
        text: String,
    },
}

const fn one() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenInputParams {
    pub session_id: Uuid,
    pub events: Vec<ScreenInput>,
}

/// Put text on the computer's clipboard, or without `text` read what is there. Only on a person's own paste or copy.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenClipboardParams {
    pub session_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ScreenClipboardResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// To the computer's own desktop app, whenever its [`ScreenStatus`] changes.
pub const SCREEN_CHANGED_NOTIFICATION: &str = "screen.changed";
