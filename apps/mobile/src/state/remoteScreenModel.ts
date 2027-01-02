// Remote control from the phone: what the keyboard's edits mean for the other computer, and how large a picture to ask
// for. Pure, so both are tested without a phone.
import type { ScreenInput, ScreenModifier } from "../../../../packages/koko-client/src/types";

/** Most pixels of a side worth asking for; the computer never sends more than it has. */
const MAX_ROOM = 4096;
/** Zoomed in further than this, more pixels would only be slower. */
const MAX_DETAIL = 3;

/** The room for the picture in device pixels, more of it once it is enlarged. */
export function screenRoom(view: { width: number; height: number }, density: number, zoom: number): { width: number; height: number } {
  const detail = density * Math.min(Math.max(zoom, 1), MAX_DETAIL);
  const side = (points: number) => Math.max(1, Math.min(MAX_ROOM, Math.round(points * detail)));
  return { width: side(view.width), height: side(view.height) };
}

/**
 * What was typed, as `terminalEdit` tells it (DEL for each character taken back), for the other computer. With modifiers
 * held on the key row, the first character is a shortcut and the rest is text.
 */
export function typedOnScreen(data: string, held: readonly ScreenModifier[] = []): ScreenInput[] {
  const events: ScreenInput[] = [];
  let modifiers = [...held];
  const press = (key: string) => {
    events.push({ type: "key", key, ...(modifiers.length ? { modifiers } : {}) });
    modifiers = [];
  };
  for (const char of data) {
    if (char === "\x7f") press("backspace");
    else if (char === "\n" || char === "\r") press("enter");
    else if (char === "\t") press("tab");
    else if (modifiers.length) press(char === " " ? "space" : char.toLowerCase());
    else {
      const last = events.at(-1);
      if (last?.type === "text") last.text += char;
      else events.push({ type: "text", text: char });
    }
  }
  return events;
}

/** What the key beside Control is called on that computer. */
export const metaKeyName = (platform: string) => platform === "macos" ? "cmd" : platform === "windows" ? "win" : "super";
export const altKeyName = (platform: string) => platform === "macos" ? "opt" : "alt";
