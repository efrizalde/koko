import assert from "node:assert/strict";
import test from "node:test";
import { remoteScreenPage, remoteScreenScript } from "../src/lib/remoteScreenPage.ts";

/** The page's script with stand-ins for the browser: a 400 by 800 phone showing a 1000 by 500 picture of a 2000 wide display. */
async function phone(t, mode = "touch") {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const sent = [], drawn = [], handlers = {}, frames = [];
  const element = () => ({ style: {}, className: "", offsetWidth: 0, getContext: () => ({ drawImage: (image, x, y) => drawn.push([image.src.split(",")[1], x, y]) }) });
  const elements = { screen: element(), pointer: element(), tap: element() };
  const window = { innerWidth: 400, innerHeight: 800, addEventListener() {}, ReactNativeWebView: { postMessage: (text) => sent.push(JSON.parse(text)) } };
  const document = { getElementById: (id) => elements[id], addEventListener: (name, handler) => { handlers[name] = handler; } };
  class Image { set src(value) { this.source = value; queueMicrotask(() => value.includes("broken") ? this.onerror() : this.onload()); } get src() { return this.source; } }
  new Function("window", "document", "Image", "requestAnimationFrame", "cancelAnimationFrame", remoteScreenScript)(
    window, document, Image, (step) => frames.push(step), () => { frames.length = 0; });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const picture = async (seq, tiles = [], more = {}) => { window.koko.picture({ seq, display: 1, width: 1000, height: 500, tiles, ...more }); await settle(); };
  await picture(1);
  window.koko.reach(2);
  window.koko.mode(mode);
  sent.length = 0;
  let down = [];
  const fire = (type, touches) => { down = touches; handlers[type]({ type, touches: touches.map(([clientX, clientY]) => ({ clientX, clientY })), preventDefault() {} }); };
  const raw = (type, touches, timeStamp) => handlers[type]({ type, timeStamp, touches: touches.map(([clientX, clientY]) => ({ clientX, clientY })), preventDefault() {} });
  return {
    raw, sent, drawn, elements, window, picture, frames,
    start: (...touches) => fire("touchstart", touches),
    move: (...touches) => fire("touchmove", touches),
    end: (...left) => fire("touchend", left),
    wait: (ms) => t.mock.timers.tick(ms),
    acts: () => sent.filter((message) => message.type === "act").flatMap((message) => message.events),
  };
}
// The picture is 400 by 200, from 300 to 500 down.
const near = (value, wanted) => assert.ok(Math.abs(value - wanted) < 1e-6, `${value} is not ${wanted}`);

test("the page loads nothing from anywhere and its script fits inside it", () => {
  assert.match(remoteScreenPage, /default-src 'none'/);
  assert.doesNotMatch(remoteScreenPage, /https?:/);
  assert.doesNotMatch(remoteScreenScript, /<\/script/i);
  // At the top level `var top` is the window itself, and the picture would never be placed.
  assert.ok(remoteScreenPage.includes(`<script>(function () {${remoteScreenScript}})();</script>`));
});

test("a tap clicks, a second one close by is a double click in the same place", async (t) => {
  const p = await phone(t);
  p.start([100, 350]); p.wait(50); p.end();
  assert.deepEqual(p.acts(), [
    { type: "move", x: 0.25, y: 0.25 },
    { type: "press", x: 0.25, y: 0.25, button: "left", count: 1 },
    { type: "release", x: 0.25, y: 0.25, button: "left" },
  ]);
  p.sent.length = 0;
  p.wait(120); p.start([106, 355]); p.end();
  assert.equal(p.acts()[1].count, 2);
  assert.equal(p.acts()[1].x, 0.25);
  p.sent.length = 0;
  p.wait(100); p.start([100, 350]); p.end();
  assert.equal(p.acts()[1].count, 1);
});

test("a tap beside the picture is nothing", async (t) => {
  const p = await phone(t);
  p.start([100, 100]); p.end();
  assert.deepEqual(p.acts(), []);
});

test("a swipe scrolls in that computer's own pixels and a flick goes on", async (t) => {
  const p = await phone(t);
  p.start([200, 400]); p.wait(16); p.move([200, 380]); p.wait(16); p.move([200, 360]); p.wait(16);
  const [first] = p.acts();
  assert.equal(first.type, "wheel");
  // 20 points are 50 of the picture's pixels and 100 of the display's.
  near(first.dy, 100);
  p.end();
  assert.equal(p.frames.length, 1);
  p.sent.length = 0;
  p.wait(16); p.frames.shift()();
  assert.ok(p.acts()[0].dy > 0);
  // A finger put down only to stop it does not click.
  p.sent.length = 0;
  p.start([200, 400]); p.end();
  assert.deepEqual(p.acts(), []);
});

test("holding and letting go is the right button, holding and moving drags", async (t) => {
  const p = await phone(t);
  p.start([200, 400]); p.wait(450);
  assert.deepEqual(p.sent, [{ type: "held" }]);
  p.end();
  assert.deepEqual(p.acts().map((event) => [event.type, event.button]), [["move", undefined], ["press", "right"], ["release", "right"]]);
  p.sent.length = 0;
  p.wait(1000); p.start([200, 400]); p.wait(450); p.move([240, 400]); p.move([900, 400]); p.end();
  const acts = p.acts();
  assert.deepEqual(acts.map((event) => event.type), ["move", "press", "move", "move", "release"]);
  assert.equal(acts[1].x, 0.5);
  near(acts[2].x, 0.6);
  // Past the edge it stays at the edge.
  assert.equal(acts[4].x, 1);
});

test("a call or a second finger cannot leave the button held", async (t) => {
  const p = await phone(t);
  p.start([200, 400]); p.wait(450); p.move([240, 400]);
  p.window.koko.mode("watch");
  assert.equal(p.acts().at(-1).type, "release");
  p.move([260, 400]); p.end();
  assert.equal(p.acts().at(-1).type, "release");
});

test("two fingers zoom without telling the other computer anything", async (t) => {
  const p = await phone(t);
  p.start([180, 400]); p.start([180, 400], [220, 400]);
  p.move([140, 400], [260, 400]); p.move([100, 400], [300, 400]); p.end([100, 400]); p.move([50, 300]); p.end();
  assert.deepEqual(p.acts(), []);
  const zoomed = p.sent.find((message) => message.type === "zoom");
  assert.ok(zoomed.zoom > 1.5);
  p.sent.length = 0;
  // The middle of the fingers stayed in place.
  p.start([200, 400]); p.end();
  near(p.acts()[1].x, 0.5);
});

test("two fingers tapped are the right button", async (t) => {
  const p = await phone(t);
  p.start([180, 400]); p.start([180, 400], [220, 400]); p.wait(80); p.end([180, 400]); p.end();
  assert.deepEqual(p.acts().map((event) => event.button), [undefined, "right", "right"]);
});

test("as a trackpad a finger moves the pointer and taps click where it is", async (t) => {
  const p = await phone(t, "trackpad");
  p.start([50, 700]); p.move([60, 700]); p.end();
  const moved = p.acts().at(-1);
  assert.equal(moved.type, "move");
  assert.ok(moved.x > 0.5);
  assert.equal(moved.y, 0.5);
  p.sent.length = 0;
  p.wait(500); p.start([50, 700]); p.end();
  assert.equal(p.acts()[1].type, "press");
  assert.equal(p.acts()[1].x, moved.x);
  p.sent.length = 0;
  p.start([180, 400]); p.start([180, 400], [220, 400]); p.move([180, 380], [220, 380]); p.move([180, 360], [220, 360]); p.end();
  assert.ok(p.acts().every((event) => event.type === "wheel" && event.x === moved.x));
  assert.ok(p.acts().length > 0);
});

test("only watching sends nothing, and tapping twice zooms", async (t) => {
  const p = await phone(t, "watch");
  p.window.koko.pointer({ x: 0.5, y: 0.5, shown: true });
  assert.equal(p.elements.pointer.style.display, "block");
  p.start([200, 400]); p.wait(500); p.end();
  p.start([200, 400]); p.move([100, 300]); p.end();
  assert.deepEqual(p.sent, []);
  p.wait(500);
  p.start([200, 400]); p.end(); p.wait(100); p.start([200, 400]); p.end();
  assert.deepEqual(p.sent, [{ type: "zoom", zoom: 2.5 }]);
});

test("pictures are drawn in order, broken tiles are left out, and each is reported", async (t) => {
  const p = await phone(t);
  p.window.koko.picture({ seq: 2, display: 1, width: 1000, height: 500, tiles: [{ x: 0, y: 0, data: "a" }, { x: 192, y: 0, data: "broken" }] });
  await p.picture(3, [{ x: 0, y: 0, data: "b" }]);
  assert.deepEqual(p.drawn, [["a", 0, 0], ["b", 0, 0]]);
  assert.deepEqual(p.sent.filter((message) => message.type === "drawn").map((message) => message.seq), [2, 3]);
});

test("moves that a busy page handles together do not turn a slow swipe into a flick", async (t) => {
  const p = await phone(t);
  const at = (type, y, timeStamp, touches = [[200, y]]) => p.raw(type, touches, timeStamp);
  at("touchstart", 350, 1000);
  // Two pixels every four milliseconds, all handled at once.
  for (let i = 1; i <= 40; i++) at("touchmove", 350 + i * 2, 1000 + i * 4);
  at("touchend", 430, 1165, []);
  p.sent.length = 0;
  p.frames.splice(0).forEach((step) => { p.wait(16); step(); });
  const first = p.acts()[0];
  assert.ok(first && Math.abs(first.dy) > 20 && Math.abs(first.dy) < 45, `${first?.dy} is not the finger's speed`);
});

test("what the phone's keyboard does becomes keys and text", async () => {
  const { typedOnScreen, screenRoom, metaKeyName } = await import("../src/state/remoteScreenModel.ts");
  assert.deepEqual(typedOnScreen("Hé 🙂"), [{ type: "text", text: "Hé 🙂" }]);
  assert.deepEqual(typedOnScreen("\x7f\x7fok\n"), [{ type: "key", key: "backspace" }, { type: "key", key: "backspace" }, { type: "text", text: "ok" }, { type: "key", key: "enter" }]);
  // A held Control makes the next character a shortcut, and only that one.
  assert.deepEqual(typedOnScreen("Cd", ["ctrl"]), [{ type: "key", key: "c", modifiers: ["ctrl"] }, { type: "text", text: "d" }]);
  assert.deepEqual(typedOnScreen(" ", ["meta"]), [{ type: "key", key: "space", modifiers: ["meta"] }]);
  assert.deepEqual(typedOnScreen(""), []);
  assert.deepEqual(screenRoom({ width: 390, height: 700 }, 3, 1), { width: 1170, height: 2100 });
  // Enlarged, more detail is asked for, up to what is worth sending.
  assert.deepEqual(screenRoom({ width: 390, height: 700 }, 3, 2), { width: 2340, height: 4096 });
  assert.deepEqual(screenRoom({ width: 390, height: 700 }, 3, 8), screenRoom({ width: 390, height: 700 }, 3, 3));
  assert.equal(metaKeyName("windows"), "win");
});
