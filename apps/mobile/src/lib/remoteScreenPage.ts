// The other computer's screen on the phone: a page with one canvas that draws the pictures and turns touches into that
// computer's mouse. It lives in a WebView because a canvas can redraw only what changed, and because zooming and moving
// then never wait for the app. The page loads nothing and only talks to the app.
//
// Touch:    tap clicks, a swipe scrolls, hold then move drags, hold and let go (or two fingers) is the right button.
// Trackpad: a finger moves the pointer from where it is; taps, holding and two fingers work on the pointer.
// Watch:    nothing is sent. In every mode two fingers zoom, and move the picture except where they scroll.

export type RemoteScreenMode = "touch" | "trackpad" | "watch";

/** What the page tells the app. */
export type RemoteScreenMessage =
  | { type: "ready" }
  | { type: "act"; events: unknown[] }
  | { type: "drawn"; seq: number }
  | { type: "zoom"; zoom: number }
  | { type: "held" };

/**
 * The page's script, on its own so tests can run it with stand-ins for the browser. No backticks or template holes in it.
 * The page runs it inside a function: `top` and other names it uses belong to the browser at the top level.
 */
export const remoteScreenScript = `
var HOLD_MS = 400, SLOP = 8, TWICE_MS = 350, TWICE_SLOP = 28, MAX_ZOOM = 8, EDGE = 48, FASTEST = 5;
var canvas = document.getElementById("screen"), pointerMark = document.getElementById("pointer"), tapMark = document.getElementById("tap");
var context = canvas.getContext("2d", { alpha: false });
var post = function (message) { window.ReactNativeWebView.postMessage(JSON.stringify(message)); };
var act = function () { post({ type: "act", events: Array.prototype.slice.call(arguments) }); };
var clamp = function (value, low, high) { return Math.min(high, Math.max(low, value)); };

// ---- where the picture is ----
var picture = null, reach = 1, mode = "watch";
var zoom = 1, left = 0, top = 0;
var pointer = { x: 0.5, y: 0.5, shown: false };
function scale() { return Math.min(window.innerWidth / picture.width, window.innerHeight / picture.height) * zoom; }
/** Keep the picture over the view: centred where it is smaller, never past its own edge where it is larger. */
function settle() {
  if (!picture) return;
  var s = scale(), width = picture.width * s, height = picture.height * s;
  left = width <= window.innerWidth ? (window.innerWidth - width) / 2 : clamp(left, window.innerWidth - width, 0);
  top = height <= window.innerHeight ? (window.innerHeight - height) / 2 : clamp(top, window.innerHeight - height, 0);
  canvas.style.transform = "translate(" + left + "px," + top + "px) scale(" + s + ")";
  var on = mode === "trackpad" || (mode === "watch" && pointer.shown);
  pointerMark.style.display = on ? "block" : "none";
  pointerMark.style.transform = "translate(" + (left + pointer.x * width) + "px," + (top + pointer.y * height) + "px)";
}
function zoomTo(next, x, y) {
  var before = scale();
  zoom = clamp(next, 1, MAX_ZOOM);
  var after = scale();
  left = x - (x - left) * after / before;
  top = y - (y - top) * after / before;
  settle();
}
function place(x, y) {
  if (!picture) return null;
  var s = scale(), at = { x: (x - left) / (picture.width * s), y: (y - top) / (picture.height * s) };
  return at.x < 0 || at.x > 1 || at.y < 0 || at.y > 1 ? null : at;
}
function nearest(x, y) {
  var s = scale();
  return { x: clamp((x - left) / (picture.width * s), 0, 1), y: clamp((y - top) / (picture.height * s), 0, 1) };
}

// ---- drawing ----
// One after the other: every picture builds on the one before.
var drawing = Promise.resolve();
function load(tile) {
  return new Promise(function (done) {
    var image = new Image();
    image.onload = function () { done({ image: image, x: tile.x, y: tile.y }); };
    image.onerror = function () { done(null); };
    image.src = "data:image/jpeg;base64," + tile.data;
  });
}
function draw(next) {
  var loaded = Promise.all(next.tiles.map(load));
  drawing = drawing.then(function () { return loaded; }).then(function (tiles) {
    if (!picture || picture.width !== next.width || picture.height !== next.height || picture.display !== next.display) {
      var other = !picture || picture.display !== next.display;
      picture = { width: next.width, height: next.height, display: next.display };
      canvas.width = next.width;
      canvas.height = next.height;
      if (other) zoom = 1;
      settle();
    }
    tiles.forEach(function (tile) { if (tile) context.drawImage(tile.image, tile.x, tile.y); });
    post({ type: "drawn", seq: next.seq });
  });
}

// ---- touches ----
var one = null, two = null, last = null, glide = 0;
var now = function () { return Date.now(); };
/** When the finger moved, not when a busy page got to it: two moves handled together are no flick. */
var stamp = 0;
function wheel(at, dx, dy) {
  // The other computer counts in its own pixels.
  var step = reach / scale();
  act({ type: "wheel", x: at.x, y: at.y, dx: -dx * step, dy: -dy * step });
}
function click(at, button, count) {
  act({ type: "move", x: at.x, y: at.y }, { type: "press", x: at.x, y: at.y, button: button, count: count }, { type: "release", x: at.x, y: at.y, button: button });
}
function tapped(at, x, y) {
  var twice = last && now() - last.at < TWICE_MS && Math.abs(last.x - x) < TWICE_SLOP && Math.abs(last.y - y) < TWICE_SLOP;
  // The second tap of a double tap is where the first was, or the computer counts two single ones.
  var where = twice ? last.where : at;
  click(where, "left", twice ? 2 : 1);
  last = twice ? null : { at: now(), x: x, y: y, where: at };
}
function mark(x, y) {
  tapMark.style.left = x + "px";
  tapMark.style.top = y + "px";
  tapMark.className = "";
  void tapMark.offsetWidth;
  tapMark.className = "shown";
}
function stopGlide() { if (glide) cancelAnimationFrame(glide); glide = 0; }
/** A flick goes on for a moment, as it does everywhere else on a phone. */
function startGlide(at, speedX, speedY) {
  var before = now();
  var step = function () {
    var passed = Math.min(50, now() - before);
    before = now();
    var rest = Math.pow(0.996, passed);
    speedX *= rest;
    speedY *= rest;
    if (Math.abs(speedX) + Math.abs(speedY) < 0.03) { glide = 0; return; }
    wheel(at, speedX * passed, speedY * passed);
    glide = requestAnimationFrame(step);
  };
  glide = requestAnimationFrame(step);
}
function letGo() {
  if (!one) return;
  clearTimeout(one.timer);
  if (one.dragging) act({ type: "release", x: one.at.x, y: one.at.y, button: "left" });
  one = null;
}
function movePointer(dx, dy) {
  var s = scale(), fast = clamp(Math.sqrt(dx * dx + dy * dy) / 6, 1, 3);
  pointer.x = clamp(pointer.x + dx * fast / (picture.width * s), 0, 1);
  pointer.y = clamp(pointer.y + dy * fast / (picture.height * s), 0, 1);
  // The picture follows a pointer about to leave the view.
  var x = left + pointer.x * picture.width * s, y = top + pointer.y * picture.height * s;
  left += clamp(x, EDGE, window.innerWidth - EDGE) - x;
  top += clamp(y, EDGE, window.innerHeight - EDGE) - y;
  settle();
  return { x: pointer.x, y: pointer.y };
}
function startOne(touch) {
  var x = touch.clientX, y = touch.clientY, stopped = !!glide;
  stopGlide();
  one = { x: x, y: y, lastX: x, lastY: y, time: stamp, kind: "", held: false, dragging: false, stopped: stopped, speedX: 0, speedY: 0, at: mode === "trackpad" ? { x: pointer.x, y: pointer.y } : place(x, y) };
  if (mode === "watch" || !one.at) return;
  one.timer = setTimeout(function () { if (one && !one.kind) { one.held = true; post({ type: "held" }); } }, HOLD_MS);
}
function moveOne(touch) {
  var x = touch.clientX, y = touch.clientY, dx = x - one.lastX, dy = y - one.lastY;
  if (!one.kind) {
    if (Math.abs(x - one.x) < SLOP && Math.abs(y - one.y) < SLOP) return;
    clearTimeout(one.timer);
    one.kind = mode === "watch" ? "look" : !one.at ? "nothing" : one.held ? "drag" : mode === "trackpad" ? "point" : "scroll";
    if (one.kind === "drag") {
      one.dragging = true;
      act({ type: "move", x: one.at.x, y: one.at.y }, { type: "press", x: one.at.x, y: one.at.y, button: "left", count: 1 });
    }
  }
  if (one.kind === "look") { left += dx; top += dy; settle(); }
  else if (one.kind === "scroll") {
    var passed = Math.max(1, stamp - one.time);
    one.speedX = 0.6 * one.speedX + 0.4 * dx / passed;
    one.speedY = 0.6 * one.speedY + 0.4 * dy / passed;
    wheel(one.at, dx, dy);
  } else if (one.kind === "point" || one.kind === "drag") {
    one.at = mode === "trackpad" ? movePointer(dx, dy) : nearest(x, y);
    act({ type: "move", x: one.at.x, y: one.at.y });
  }
  one.lastX = x;
  one.lastY = y;
  one.time = stamp;
}
function endOne() {
  var it = one;
  if (!it) return;
  if (it.dragging) { letGo(); return; }
  clearTimeout(it.timer);
  one = null;
  // A finger that only stopped a flick meant nothing else.
  if (it.stopped && !it.kind) return;
  if (it.kind === "scroll" && stamp - it.time < 60 && Math.abs(it.speedX) + Math.abs(it.speedY) > 0.3)
    startGlide(it.at, clamp(it.speedX, -FASTEST, FASTEST), clamp(it.speedY, -FASTEST, FASTEST));
  if (it.kind) return;
  if (mode === "watch") {
    // Twice zooms in there, twice again back out.
    var twice = last && now() - last.at < TWICE_MS;
    last = twice ? null : { at: now(), x: it.x, y: it.y };
    if (twice && picture) { zoomTo(zoom > 1.05 ? 1 : 2.5, it.x, it.y); post({ type: "zoom", zoom: zoom }); }
    return;
  }
  if (!it.at) return;
  if (mode === "touch") mark(it.x, it.y);
  if (it.held) click(it.at, "right", 1);
  else tapped(it.at, it.x, it.y);
}
function pair(touches) {
  var a = touches[0], b = touches[1], x = a.clientX - b.clientX, y = a.clientY - b.clientY;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, apart: Math.max(1, Math.sqrt(x * x + y * y)) };
}
function startTwo(touches) {
  stopGlide();
  var at = pair(touches);
  two = { start: at, last: at, zoom: zoom, time: now(), kind: "", where: mode === "trackpad" ? { x: pointer.x, y: pointer.y } : place(at.x, at.y) };
}
function moveTwo(touches) {
  var at = pair(touches), dx = at.x - two.last.x, dy = at.y - two.last.y;
  if (!two.kind) {
    var spread = Math.abs(at.apart - two.start.apart);
    if (spread < SLOP * 1.5 && Math.abs(at.x - two.start.x) < SLOP && Math.abs(at.y - two.start.y) < SLOP) return;
    two.kind = mode === "trackpad" && spread < SLOP * 1.5 ? "scroll" : "zoom";
    two.zoom = zoom * two.start.apart / at.apart;
  }
  if (two.kind === "scroll") wheel(two.where, dx, dy);
  else { left += dx; top += dy; zoomTo(two.zoom * at.apart / two.start.apart, at.x, at.y); }
  two.last = at;
}
function endTwo() {
  var it = two;
  two = null;
  if (it.kind === "zoom") post({ type: "zoom", zoom: zoom });
  else if (!it.kind && it.where && mode !== "watch" && now() - it.time < HOLD_MS) {
    if (mode === "touch") mark(it.last.x, it.last.y);
    click(it.where, "right", 1);
  }
}
/** After two fingers, the one left behind does nothing until it is lifted too. */
var spent = false;
function touch(event) {
  event.preventDefault();
  stamp = event.timeStamp || now();
  if (!picture) return;
  var touches = event.touches, kind = event.type;
  if (kind === "touchstart") {
    if (touches.length === 1) { spent = false; startOne(touches[0]); }
    else if (touches.length === 2 && !(one && one.dragging)) { if (one) clearTimeout(one.timer); one = null; startTwo(touches); }
  } else if (kind === "touchmove") {
    if (two && touches.length >= 2) moveTwo(touches);
    else if (one && !spent) moveOne(touches[0]);
  } else {
    if (two && touches.length < 2) { endTwo(); spent = true; }
    else if (touches.length === 0) { if (kind === "touchcancel") letGo(); else if (!spent) endOne(); }
  }
  if (touches.length === 0) { one = null; spent = false; }
}
["touchstart", "touchmove", "touchend", "touchcancel"].forEach(function (name) { document.addEventListener(name, touch, { passive: false }); });
window.addEventListener("resize", settle);

window.koko = {
  picture: draw,
  /** Where the other computer's pointer is, and how many of its pixels one of the picture's covers. */
  pointer: function (at) {
    // The finger knows better where it is than an answer that is already old.
    if (mode === "trackpad" && one) return;
    pointer.x = at.x;
    pointer.y = at.y;
    pointer.shown = at.shown;
    settle();
  },
  reach: function (value) { reach = value; },
  mode: function (next) { letGo(); stopGlide(); mode = next; settle(); },
  /** A new connection starts from nothing. */
  clear: function () { drawing = drawing.then(function () { picture = null; canvas.width = canvas.width; zoom = 1; pointerMark.style.display = "none"; }); }
};
post({ type: "ready" });
`;

const POINTER = `<svg id="pointer" width="22" height="22" viewBox="0 0 20 20"><path d="M3 2v14.2l3.7-3.5 2.4 5.3 2.5-1.1-2.4-5.2h5.1z" fill="#000" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;

export const remoteScreenPage = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#0b0b0b;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
#screen{position:absolute;left:0;top:0;transform-origin:0 0}
#pointer{position:absolute;left:-3px;top:-2px;display:none;filter:drop-shadow(0 1px 1px rgba(0,0,0,.5))}
#tap{position:absolute;width:32px;height:32px;margin:-16px;border-radius:50%;background:rgba(255,255,255,.55);opacity:0;pointer-events:none}
#tap.shown{animation:tap .32s ease-out}
@keyframes tap{from{opacity:.8;transform:scale(.4)}to{opacity:0;transform:scale(1.2)}}
@media (prefers-reduced-motion:reduce){#tap.shown{animation-duration:.01s}}</style></head>
<body><canvas id="screen"></canvas>${POINTER}<div id="tap"></div><script>(function () {${remoteScreenScript}})();</script></body></html>`;
