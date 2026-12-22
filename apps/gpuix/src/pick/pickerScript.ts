// The element picker that runs inside the Preview page and inline visuals (`native/webview.m` `frame`: the page's frame, in
// Koko's isolated content world; on Windows the same `KokoPreview` world through the DevTools protocol,
// `native/webview-win/src/host.rs`). The page shares the DOM with it but cannot reach its globals or the `kokoFrame` message
// handler, so a page cannot fake a pick. Everything it reads from the page (text, HTML, selector) is still the page's data.
//
// It installs once per document and does two things:
//  - `⌥-click` on an element posts an `anchor` message (the composer adds a chip), always on, picking or not;
//  - `__kokoPicker.start()` draws the picking overlay (spec `cards/spec.md` §3): the page dims, the hovered element gets a ring and
//    a label, a floating bar says what to do. A click posts `picked`, a drag posts `region` (the drawn box, with the element
//    under its centre as context), Esc or "Stop" posts `cancelled` and leaves the page exactly as it was; ⌘-click or ↑ selects the
//    parent, ↓ goes back down, Tab / ⇧Tab steps through the page's visible elements, ↵ picks the hovered element
//    (⇧↵ and IME composition never pick). Each payload carries the viewport size and a bounded style readout
//    (colour, background, font, padding, margin, radius) beside the selector, text and box.
//
// Messages are `{ kind: 'pick', event, payload? }` through `webkit.messageHandlers.kokoFrame`; each payload is bounded (< 4 KB).
// Only trusted input counts (`event.isTrusted`): the page shares the DOM and can dispatch synthetic ⌥-clicks, clicks and keys at
// the picker's listeners, which must not become an anchor, a pick or a cancel.
// No source in this string may contain a backtick or `${`: it is a raw template.

export const PICKER_SOURCE = String.raw`(function () {
  var KEY = '__kokoPicker';
  if (window[KEY]) return 'ready';
  var MAX_TEXT = 300, MAX_HTML = 1500, MAX_SELECTOR = 400;
  var post = function (event, payload) {
    try { window.webkit.messageHandlers.kokoFrame.postMessage({ kind: 'pick', event: event, payload: payload || null }); } catch (error) {}
  };
  var esc = function (value) { return (window.CSS && CSS.escape) ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&'); };
  var unique = function (selector) { try { return document.querySelectorAll(selector).length === 1; } catch (error) { return false; } };

  function selectorFor(el) {
    var kid = el.getAttribute && el.getAttribute('data-koko-id');
    if (kid) {
      var byId = '[data-koko-id="' + kid.replace(/"/g, '\\"') + '"]';
      if (unique(byId)) return byId;
    }
    var parts = [], node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 6) {
      var name = node.localName;
      if (node.id && unique('#' + esc(node.id))) { parts.unshift('#' + esc(node.id)); break; }
      var classes = Array.prototype.slice.call(node.classList || []).filter(function (c) { return c.length < 30 && !/^[0-9]/.test(c); }).slice(0, 2);
      name += classes.map(function (c) { return '.' + esc(c); }).join('');
      var siblings = node.parentElement ? Array.prototype.filter.call(node.parentElement.children, function (n) { return n.localName === node.localName; }) : [];
      if (siblings.length > 1) name += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      parts.unshift(name);
      var candidate = parts.join(' > ');
      if (unique(candidate)) return candidate.slice(0, MAX_SELECTOR);
      node = node.parentElement;
    }
    return (parts.join(' > ') || el.localName).slice(0, MAX_SELECTOR);
  }

  function styleReadout(el) {
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return null;
      var pick = function (value) { var text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 120); return text || null; };
      var font = pick((cs.fontWeight || '') + ' ' + (cs.fontSize || '') + ' ' + (cs.fontFamily || ''));
      var styles = {
        color: pick(cs.color), background: pick(cs.backgroundColor), font: font,
        padding: pick(cs.padding), margin: pick(cs.margin), radius: pick(cs.borderRadius)
      };
      for (var key in styles) if (!styles[key]) delete styles[key];
      return Object.keys(styles).length ? styles : null;
    } catch (error) { return null; }
  }

  function describe(el) {
    var rect = el.getBoundingClientRect();
    var text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    var owner = el.closest ? el.closest('[data-koko-id]') : null;
    var out = {
      selector: selectorFor(el), tag: el.localName, text: text,
      html: String(el.outerHTML || '').slice(0, MAX_HTML),
      page_url: String(location.href).split('#')[0].slice(0, 500),
      box: { x: Math.round(rect.x * 10) / 10, y: Math.round(rect.y * 10) / 10, width: Math.round(rect.width * 10) / 10, height: Math.round(rect.height * 10) / 10 },
      viewport: { width: Math.round(window.innerWidth || 0), height: Math.round(window.innerHeight || 0) }
    };
    var styles = styleReadout(el);
    if (styles) out.styles = styles;
    if (owner) out.id = String(owner.getAttribute('data-koko-id')).slice(0, 200);
    return out;
  }

  // ⌥-click: the person points at something while writing. Capture phase, so the page never sees the click.
  var anchorTarget = null;
  function inOverlay(event) { return overlay && event.target === overlay.host; }
  function onAnchorDown(event) { if (event.isTrusted && !picking && event.altKey && event.button === 0) { event.preventDefault(); event.stopImmediatePropagation(); anchorTarget = event.target; } }
  function onAnchorClick(event) {
    if (!event.isTrusted || picking || !event.altKey || event.button !== 0) return;
    event.preventDefault(); event.stopImmediatePropagation();
    var el = event.target;
    if (el && el.nodeType === 1) post('anchor', describe(el));
  }
  document.addEventListener('mousedown', onAnchorDown, true);
  document.addEventListener('click', onAnchorClick, true);

  // The picking overlay.
  var picking = false, overlay = null, hovered = null, depth = 0, lastTarget = null, dragStart = null;
  var CSSTEXT = '.dim{position:fixed;inset:0;background:rgba(20,20,20,.18);opacity:0;transition:opacity 150ms cubic-bezier(.23,1,.32,1)}' +
    '.dim.on{opacity:1}' +
    '.ring{position:fixed;display:none;box-sizing:border-box;border:2px solid #3386d6;border-radius:6px;background:rgba(51,134,214,.10);box-shadow:0 0 0 5px rgba(51,134,214,.22)}' +
    '.tag{position:fixed;display:none;box-sizing:border-box;height:22px;padding:0 8px;border-radius:6px;background:#1f5f9e;color:#fff;font:600 11.5px/22px -apple-system,system-ui,sans-serif;white-space:nowrap;max-width:calc(100vw - 16px);overflow:hidden;text-overflow:ellipsis}' +
    '.ring.dark,.region.dark{border-color:#D8F795;background:rgba(216,247,149,.10);box-shadow:0 0 0 1px rgba(21,21,21,.7),0 0 0 5px rgba(216,247,149,.22)}' +
    '.tag.dark{background:#D8F795;color:#151515}' +
    '.tag code{font:500 10.5px/22px Menlo,ui-monospace,monospace;opacity:.85;margin-left:6px}' +
    '.region{position:fixed;display:none;box-sizing:border-box;border:2px dashed #3386d6;border-radius:6px;background:rgba(51,134,214,.12)}' +
    '.bar{position:fixed;top:14px;left:50%;transform:translate(-50%,-4px);display:flex;align-items:center;gap:10px;height:34px;padding:0 6px 0 14px;border-radius:999px;background:rgba(28,28,28,.82);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px);color:#fff;font:500 12.5px/1 -apple-system,system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.28);pointer-events:auto;opacity:0;transition:opacity 150ms cubic-bezier(.23,1,.32,1),transform 150ms cubic-bezier(.23,1,.32,1);white-space:nowrap}' +
    '.bar.on{opacity:1;transform:translate(-50%,0)}' +
    '.stop{display:flex;align-items:center;gap:6px;height:24px;padding:0 6px 0 10px;border:0;border-radius:999px;background:rgba(255,255,255,.12);color:#fff;font:inherit;cursor:pointer}' +
    '.stop:hover{background:rgba(255,255,255,.2)}' +
    '.stop kbd{font:600 10.5px/16px -apple-system,system-ui,sans-serif;padding:0 5px;border-radius:5px;background:rgba(255,255,255,.14)}' +
    '@media (prefers-reduced-motion: reduce){.dim,.bar{transition:opacity 150ms linear}.bar{transform:translate(-50%,0)}}';

  function build(text, variant) {
    var host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    var root = host.attachShadow({ mode: 'closed' });
    var style = document.createElement('style'); style.textContent = CSSTEXT; root.appendChild(style);
    var dim = document.createElement('div'); dim.className = 'dim'; root.appendChild(dim);
    var ring = document.createElement('div'); ring.className = 'ring'; root.appendChild(ring);
    var tag = document.createElement('div'); tag.className = 'tag'; root.appendChild(tag);
    var region = document.createElement('div'); region.className = 'region'; root.appendChild(region);
    if (variant === 'dark') { ring.className = 'ring dark'; tag.className = 'tag dark'; region.className = 'region dark'; }
    var bar = document.createElement('div'); bar.className = 'bar';
    var label = document.createElement('span'); label.textContent = text || 'Click the element you mean'; bar.appendChild(label);
    var stop = document.createElement('button'); stop.className = 'stop'; stop.type = 'button';
    stop.appendChild(document.createTextNode('Stop'));
    var kbd = document.createElement('kbd'); kbd.textContent = 'esc'; stop.appendChild(kbd);
    stop.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); if (event.isTrusted) finish('cancelled'); });
    bar.appendChild(stop); root.appendChild(bar);
    document.documentElement.appendChild(host);
    requestAnimationFrame(function () { dim.className = 'dim on'; bar.className = 'bar on'; });
    return { host: host, ring: ring, tag: tag, region: region };
  }

  function ancestor(el, up) { var node = el; for (var i = 0; i < up && node && node.parentElement && node.parentElement !== document.documentElement; i++) node = node.parentElement; return node; }
  function current() { return lastTarget ? ancestor(lastTarget, depth) : null; }
  function paint() {
    var el = current();
    if (!overlay || !el || el === document.documentElement) { if (overlay) { overlay.ring.style.display = 'none'; overlay.tag.style.display = 'none'; } return; }
    hovered = el;
    var rect = el.getBoundingClientRect();
    var ring = overlay.ring.style;
    ring.display = 'block'; ring.left = rect.left + 'px'; ring.top = rect.top + 'px'; ring.width = rect.width + 'px'; ring.height = rect.height + 'px';
    var tag = overlay.tag;
    var short = el.localName + (el.id ? '#' + el.id : '') + (el.classList && el.classList.length ? '.' + el.classList[0] : '');
    tag.textContent = '';
    var strong = document.createElement('span'); strong.textContent = el.localName; tag.appendChild(strong);
    var meta = document.createElement('code'); meta.textContent = short.slice(el.localName.length) + (short.length > el.localName.length ? ' · ' : '') + Math.round(rect.width) + ' × ' + Math.round(rect.height); tag.appendChild(meta);
    tag.style.display = 'block';
    var below = rect.bottom + 8 + 22 <= window.innerHeight;
    tag.style.top = (below ? rect.bottom + 8 : Math.max(4, rect.top - 30)) + 'px';
    tag.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - 220)) + 'px';
  }

  function dragBox(event) {
    var x = Math.min(dragStart.x, event.clientX), y = Math.min(dragStart.y, event.clientY);
    return { x: x, y: y, width: Math.abs(event.clientX - dragStart.x), height: Math.abs(event.clientY - dragStart.y) };
  }
  function describeRegion(box) {
    var el = null;
    try { el = document.elementFromPoint ? document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null; } catch (error) {}
    if (!el || el.nodeType !== 1 || (overlay && el === overlay.host)) el = document.body || document.documentElement;
    var out = describe(el);
    delete out.styles; delete out.id;
    out.box = { x: Math.round(box.x * 10) / 10, y: Math.round(box.y * 10) / 10, width: Math.round(box.width * 10) / 10, height: Math.round(box.height * 10) / 10 };
    out.region = true;
    return out;
  }
  function onDown(event) {
    if (inOverlay(event)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.isTrusted && event.button === 0 && typeof event.clientX === 'number') dragStart = { x: event.clientX, y: event.clientY };
  }
  function onUp(event) {
    if (inOverlay(event)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!event.isTrusted || !dragStart || typeof event.clientX !== 'number') { dragStart = null; return; }
    var box = dragBox(event); dragStart = null;
    if (box.width >= 12 && box.height >= 12) {
      finish('region', describeRegion(box));
      // The click that follows the drag is the page's unless swallowed once, here, after teardown.
      var swallowClick = function (click) { document.removeEventListener('click', swallowClick, true); click.preventDefault(); click.stopImmediatePropagation(); };
      document.addEventListener('click', swallowClick, true);
      setTimeout(function () { document.removeEventListener('click', swallowClick, true); }, 500);
      return;
    }
    if (overlay) overlay.region.style.display = 'none';
    paint();
  }
  function onMove(event) {
    if (dragStart && event.isTrusted && typeof event.clientX === 'number') {
      var box = dragBox(event);
      if (overlay && (box.width >= 4 || box.height >= 4)) {
        overlay.ring.style.display = 'none'; overlay.tag.style.display = 'none';
        var region = overlay.region.style;
        region.display = 'block'; region.left = box.x + 'px'; region.top = box.y + 'px'; region.width = box.width + 'px'; region.height = box.height + 'px';
      }
      return;
    }
    if (!event.isTrusted || inOverlay(event)) return;
    var el = event.target;
    if (!el || el.nodeType !== 1) return;
    if (el !== lastTarget) depth = 0;
    lastTarget = el;
    if (event.metaKey) depth = Math.max(depth, 1);
    paint();
  }
  function swallow(event) { if (inOverlay(event)) return; event.preventDefault(); event.stopImmediatePropagation(); }
  function onClick(event) {
    if (inOverlay(event)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!event.isTrusted) return;
    if (event.target && event.target.nodeType === 1 && event.target !== lastTarget) { lastTarget = event.target; depth = event.metaKey ? 1 : 0; }
    var el = current() || event.target;
    if (el && el.nodeType === 1) finish('picked', describe(el));
  }
  // Keyboard-only picking: Tab steps through visible elements in document order (⇧Tab back), wrapping at both ends.
  function stepElement(direction) {
    var nodes = [];
    try { nodes = Array.prototype.slice.call(document.querySelectorAll('body *'), 0, 5000); } catch (error) { return; }
    var visible = nodes.filter(function (el) {
      if (!el || el.nodeType !== 1 || (overlay && el === overlay.host)) return false;
      var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      return !!rect && rect.width > 0 && rect.height > 0;
    });
    if (!visible.length) return;
    var at = visible.indexOf(lastTarget);
    var next = at === -1 ? (direction > 0 ? visible[0] : visible[visible.length - 1])
      : visible[(at + direction + visible.length) % visible.length];
    lastTarget = next; depth = 0;
    try { if (next.scrollIntoView) next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (error) {}
    paint();
  }
  function onKey(event) {
    if (!event.isTrusted) { event.stopImmediatePropagation(); return; }
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); finish('cancelled'); return; }
    if (event.key === 'Tab') { event.preventDefault(); event.stopImmediatePropagation(); stepElement(event.shiftKey ? -1 : 1); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); event.stopImmediatePropagation(); depth += 1; paint(); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); event.stopImmediatePropagation(); depth = Math.max(0, depth - 1); paint(); return; }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && current()) { event.preventDefault(); event.stopImmediatePropagation(); finish('picked', describe(current())); return; }
    event.stopImmediatePropagation();
  }
  var EVENTS = ['pointerdown', 'pointerup', 'dblclick', 'contextmenu', 'auxclick', 'touchstart', 'touchend'];
  function listen(on) {
    var method = on ? 'addEventListener' : 'removeEventListener';
    document[method]('mousemove', onMove, true);
    document[method]('mousedown', onDown, true);
    document[method]('mouseup', onUp, true);
    document[method]('click', onClick, true);
    document[method]('keydown', onKey, true);
    document[method]('keyup', swallow, true);
    window[method]('scroll', paint, true);
    window[method]('resize', paint, true);
    for (var i = 0; i < EVENTS.length; i++) document[method](EVENTS[i], swallow, true);
  }
  function teardown() {
    if (!picking) return;
    picking = false; listen(false);
    if (overlay) { overlay.host.remove(); overlay = null; }
    hovered = null; lastTarget = null; depth = 0; dragStart = null;
  }
  function finish(event, payload) { teardown(); post(event, payload); }

  window[KEY] = {
    start: function (text, variant) {
      if (picking) return 'picking';
      picking = true; depth = 0; lastTarget = null; overlay = build(typeof text === 'string' ? text : '', variant); listen(true);
      try { window.focus(); } catch (error) {}
      return 'picking';
    },
    stop: function () { teardown(); return 'stopped'; }
  };
  return 'ready';
})()`
