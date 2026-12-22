// The recorder that runs inside the Preview page (`native/webview.m` `frame`:
// the page's frame, in Koko's isolated content world; on Windows the same
// `KokoPreview` world through the DevTools protocol). The page shares the DOM
// with it but cannot reach its globals or the `kokoFrame` message handler, so
// a page cannot fake input. Only trusted input counts (`event.isTrusted`):
// the page can dispatch synthetic clicks and keys at these listeners, and
// none of them may become a recorded interaction or an overlay.
//
// While recording it draws the overlays the video will show, from the input
// events themselves: a cursor that eases to the pointer (300 ms), a click
// ring that starts when the cursor arrives, and key chips. Keys typed into
// secret fields are never named: the chip and the event say only that a
// masked key was pressed. Each event posts through
// `webkit.messageHandlers.kokoFrame` as `{ kind: 'record', event }` with a
// timestamp relative to the recording's start.
// No source in this string may contain a backtick or `${`: it is a raw template.

export const RECORDER_SOURCE = String.raw`(function () {
  var KEY = '__kokoRecorder';
  if (window[KEY]) return 'ready';
  var epoch = 0, opts = { cursor: true, rings: true, keys: false, mac: true };
  var appearance = 'light';
  var host = null, root = null, cursorEl = null, chipsEl = null;
  var easeEnd = 0, lastMovePost = 0, lastWheelPost = 0, lastScrollPost = 0, lastMaskedChip = 0;
  var lastPath = '', pathTimer = 0, recording = false;
  var reduced = false;
  try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (error) {}
  var post = function (event) {
    try { window.webkit.messageHandlers.kokoFrame.postMessage({ kind: 'record', event: event }); } catch (error) {}
  };
  var now = function () { return Math.round(performance.timeOrigin + performance.now() - epoch); };
  var pathOf = function () { try { return String(location.pathname || '/').slice(0, 200); } catch (error) { return '/'; } };

  var SECRET_AC = { 'current-password': 1, 'new-password': 1, 'one-time-code': 1, 'cc-number': 1, 'cc-csc': 1, 'cc-exp': 1, 'cc-exp-month': 1, 'cc-exp-year': 1 };
  var SECRET_NAME = /pass(word|code)?|secret|token|otp|one[-_ ]?time|cvv|cvc|pin\b|api[-_ ]?key/i;
  function secretField(el) {
    if (!el || el.nodeType !== 1) return false;
    var type = String(el.getAttribute && el.getAttribute('type') || el.localName || '').toLowerCase();
    if (type === 'password') return true;
    var ac = String(el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    for (var i = 0; i < ac.length; i++) if (SECRET_AC[ac[i]]) return true;
    return SECRET_NAME.test(String(el.getAttribute && el.getAttribute('name') || '')) || SECRET_NAME.test(String(el.id || ''));
  }
  function fieldOf(target) {
    var el = target && target.nodeType === 1 ? target : null;
    if (!el) return null;
    if (el.closest) { var found = el.closest('input,textarea,select,[contenteditable]'); if (found) return found; }
    return el;
  }
  // Focus whose field type cannot be checked stays hidden, like a password
  // field: a custom element (its inner field is retargeted away), an
  // embedded frame, or shadow-DOM internals that are not a plain field.
  function unknownField(event, field) {
    var tag = String(field && field.localName || '').toLowerCase();
    if (tag.indexOf('-') !== -1 || tag === 'iframe' || tag === 'frame' || tag === 'embed' || tag === 'object') return true;
    try {
      var path = event.composedPath ? event.composedPath() : [];
      var inner = path && path[0];
      if (inner && inner !== event.target) {
        var innerTag = String(inner.localName || '').toLowerCase();
        if (innerTag !== 'input' && innerTag !== 'textarea' && innerTag !== 'select') return true;
      }
    } catch (error) { return true; }
    return false;
  }
  function keyLabel(event) {
    var key = event.key || '';
    if (key === 'Meta' || key === 'Control' || key === 'Alt' || key === 'Shift' || key === 'CapsLock' || key === 'Dead') return '';
    var named = { ' ': 'Space', Enter: 'Enter', Escape: 'Esc', Backspace: '⌫', Delete: 'Del', Tab: 'Tab', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn' };
    var base = named[key] || (key.length === 1 ? key : key.slice(0, 12));
    var parts = [];
    if (event.metaKey) parts.push(opts.mac ? '⌘' : 'Win');
    if (event.ctrlKey) parts.push(opts.mac ? '⌃' : 'Ctrl');
    if (event.altKey) parts.push(opts.mac ? '⌥' : 'Alt');
    if (event.shiftKey && (base.length > 1 || /[a-z]/i.test(base))) parts.push(opts.mac ? '⇧' : 'Shift');
    if (base.length === 1 && /[a-z]/i.test(base)) base = base.toUpperCase();
    parts.push(base);
    return parts.join(opts.mac ? '' : '+');
  }

  var CSS = '.cursor{position:fixed;left:0;top:0;width:22px;height:22px;pointer-events:none;opacity:0;transition:transform 300ms cubic-bezier(.22,1,.36,1),opacity 120ms linear;will-change:transform}' +
    '.cursor.jump{transition:opacity 120ms linear}' +
    '.cursor svg{display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}' +
    '.ring{position:fixed;width:36px;height:36px;margin:-18px 0 0 -18px;border:2px solid #3386d6;border-radius:50%;background:rgba(51,134,214,.12);pointer-events:none}' +
    '.ring.dark{border-color:#D8F795;background:rgba(216,247,149,.12);box-shadow:0 0 0 1px rgba(21,21,21,.7)}' +
    '.chips{position:fixed;left:14px;bottom:14px;display:flex;gap:6px;pointer-events:none}' +
    '.chip{padding:5px 10px;border-radius:8px;background:rgba(20,20,20,.82);color:#f1f0ea;font:500 13px/1.2 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3)}';
  function buildOverlay() {
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    root = host.attachShadow({ mode: 'closed' });
    var style = document.createElement('style'); style.textContent = CSS; root.appendChild(style);
    cursorEl = document.createElement('div');
    cursorEl.className = 'cursor' + (reduced ? ' jump' : '');
    cursorEl.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M4 2 L18 11 L11.5 12.5 L14 19 L11 20.5 L8.5 13.5 L4 17 Z" fill="#fff" stroke="#151515" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    root.appendChild(cursorEl);
    chipsEl = document.createElement('div'); chipsEl.className = 'chips'; root.appendChild(chipsEl);
    (document.documentElement || document.body).appendChild(host);
  }
  function moveCursor(x, y) {
    if (!cursorEl || !opts.cursor) return;
    cursorEl.style.opacity = '1';
    cursorEl.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    easeEnd = reduced ? performance.now() : performance.now() + 300;
  }
  function ring(x, y) {
    if (!root || !opts.rings) return;
    var wait = Math.max(0, easeEnd - performance.now());
    setTimeout(function () {
      if (!recording || !root) return;
      var el = document.createElement('div'); el.className = 'ring';
      if (appearance === 'dark') el.classList.add('dark');
      el.style.left = x + 'px'; el.style.top = y + 'px';
      root.appendChild(el);
      var anim = el.animate([{ transform: 'scale(.3)', opacity: .95 }, { transform: 'scale(1.15)', opacity: 0 }], { duration: 450, easing: 'cubic-bezier(.22,1,.36,1)' });
      anim.onfinish = function () { el.remove(); };
      setTimeout(function () { el.remove(); }, 600);
    }, wait);
  }
  function chip(label) {
    if (!chipsEl || !opts.keys || !label) return;
    var el = document.createElement('div'); el.className = 'chip'; el.textContent = label;
    chipsEl.appendChild(el);
    while (chipsEl.children.length > 5) chipsEl.firstChild.remove();
    el.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 120, easing: 'cubic-bezier(.23,1,.32,1)' });
    setTimeout(function () { var a = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180 }); a.onfinish = function () { el.remove(); }; setTimeout(function () { el.remove(); }, 250); }, 1200);
  }

  function onMove(event) {
    if (!event.isTrusted) return;
    moveCursor(event.clientX, event.clientY);
    var t = now();
    if (t - lastMovePost >= 33) { lastMovePost = t; post({ t: t, kind: 'move', x: event.clientX, y: event.clientY }); }
  }
  function onDown(event) {
    if (!event.isTrusted) return;
    moveCursor(event.clientX, event.clientY);
    ring(event.clientX, event.clientY);
    post({ t: now(), kind: 'down', x: event.clientX, y: event.clientY, button: event.button || 0 });
  }
  function onUp(event) {
    if (!event.isTrusted) return;
    post({ t: now(), kind: 'up', x: event.clientX, y: event.clientY, button: event.button || 0 });
  }
  function onClick(event) {
    if (!event.isTrusted) return;
    post({ t: now(), kind: 'click', x: event.clientX, y: event.clientY, button: event.button || 0 });
  }
  function onWheel(event) {
    if (!event.isTrusted) return;
    var t = now();
    if (t - lastWheelPost >= 100) { lastWheelPost = t; post({ t: t, kind: 'wheel', x: event.clientX, y: event.clientY, dy: event.deltaY || 0 }); }
  }
  function onScroll() {
    var t = now();
    if (t - lastScrollPost >= 100) { lastScrollPost = t; post({ t: t, kind: 'scroll', x: window.scrollX || 0, y: window.scrollY || 0 }); }
  }
  function onKey(event) {
    if (!event.isTrusted || !opts.keys) return;
    var field = fieldOf(event.target);
    if (secretField(field) || unknownField(event, field)) {
      post({ t: now(), kind: 'key', label: '', masked: true });
      var t = performance.now();
      if (t - lastMaskedChip >= 800) { lastMaskedChip = t; chip('•••'); }
      return;
    }
    var label = keyLabel(event);
    if (!label) return;
    post({ t: now(), kind: 'key', label: label, masked: false });
    chip(label);
  }
  function onNav() {
    var path = pathOf();
    if (path !== lastPath) { lastPath = path; post({ t: now(), kind: 'navigate', path: path }); }
  }
  function onResize() { post({ t: now(), kind: 'resize', width: window.innerWidth || 0, height: window.innerHeight || 0 }); }

  var api = {
    start: function (config) {
      epoch = config && config.epoch ? config.epoch : Date.now();
      if (config) { opts.cursor = config.cursor !== false; opts.rings = config.rings !== false; opts.keys = config.keys === true; opts.mac = config.mac !== false; appearance = config.appearance === 'dark' ? 'dark' : 'light'; }
      if (recording) return 'ready';
      recording = true;
      buildOverlay();
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerdown', onDown, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('wheel', onWheel, true);
      document.addEventListener('scroll', onScroll, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('popstate', onNav);
      window.addEventListener('hashchange', onNav);
      window.addEventListener('resize', onResize);
      lastPath = pathOf();
      post({ t: now(), kind: 'navigate', path: lastPath });
      onResize();
      pathTimer = setInterval(onNav, 500);
      return 'ready';
    },
    stop: function () {
      if (!recording) return 'stopped';
      recording = false;
      clearInterval(pathTimer);
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('wheel', onWheel, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('popstate', onNav);
      window.removeEventListener('hashchange', onNav);
      window.removeEventListener('resize', onResize);
      if (host) host.remove();
      host = null; root = null; cursorEl = null; chipsEl = null;
      return 'stopped';
    }
  };
  window[KEY] = api;
  return 'ready';
})()`

/** Install (or re-install after a navigation) and start the recorder in a document. */
export function recorderStartScript(config: { epoch: number; cursor: boolean; rings: boolean; keys: boolean; mac: boolean; appearance?: 'light' | 'dark' }): string {
  return `${RECORDER_SOURCE};window.__kokoRecorder.start(${JSON.stringify(config)})`
}

export const RECORDER_STOP_SCRIPT = `window.__kokoRecorder ? window.__kokoRecorder.stop() : 'absent'`
