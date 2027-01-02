// Koko's side of a page the agent browser shows. It runs in an isolated world of every frame, so
// the page can neither see nor change it, and it only reads the page and reports what it found.
// Input is never faked here: clicks and keys are sent by the browser itself.
(() => {
  if (globalThis.__koko) return;
  const ids = new WeakMap(), byId = new Map();
  let next = 0;
  const idOf = (el) => {
    let id = ids.get(el);
    if (!id) {
      id = ++next;
      ids.set(el, id);
      byId.set(id, new WeakRef(el));
    }
    return id;
  };
  const get = (id) => {
    const el = byId.get(id)?.deref();
    return el && el.isConnected ? el : null;
  };
  const clean = (text, max = 200) => {
    const one = String(text ?? "").replace(/\s+/g, " ").trim();
    return one.length > max ? one.slice(0, max - 1) + "…" : one;
  };
  const visible = (el) => el.checkVisibility({ visibilityProperty: true });
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map((n) => Math.round(n));
  };
  const attr = (el, name) => el.getAttribute(name);

  // ---- secrets ----
  const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;
  const SECRET_NAME = /pass(word|code|phrase)|\b(otp|pin|cvv|cvc|csc)\b|one.?time|security.?code|card.?(number|num|no)|verification.?code|(auth\w*|log.?in|sign.?in).?code|\b(2fa|mfa|two.?factor)\b|\d.?digit.?code|kata.?sandi|kode.?(verifikasi|otp|keamanan|masuk)/i;
  const CARD_NAME = /\b(cvv|cvc|csc)\d?\b|card.?(number|num|no|security|verification)/i;
  // Pages of this computer are the user's own work, where "show password" has to work as they wrote it.
  const outside = !/^(localhost|.+\.localhost|127\.[\d.]+|\[::1\]|0\.0\.0\.0)$/.test(location.hostname);
  // Boxes that held a password on a site. They stay secret when the page shows the characters.
  const kept = new WeakMap(), keptRefs = [];
  const keep = (el, kind) => {
    if (kept.has(el)) return;
    kept.set(el, kind);
    keptRefs.push(new WeakRef(el));
  };
  // One of the boxes a code is split over: a single digit each, four to eight in a row.
  const digit = (el) => el.maxLength === 1 && (el.inputMode === "numeric" || el.type === "tel" || el.type === "number" || /\\d|0-9/.test(attr(el, "pattern") || ""));
  const siblings = (el) => [...(el.form || el.getRootNode()).querySelectorAll("input")];
  const codeBox = (el) => {
    if (!digit(el)) return false;
    const boxes = siblings(el).filter(digit).length;
    return boxes >= 4 && boxes <= 8;
  };
  // A box for a password, a one-time code or a card. A name the page chose can only add to this.
  const secretKind = (el) => {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return null;
    if (kept.has(el)) return kept.get(el);
    const type = (el.type || "text").toLowerCase(), auto = attr(el, "autocomplete") || "";
    if (/(^|\s)cc-/i.test(auto)) return "card";
    if (type === "password") {
      const kind = CARD_NAME.test([el.name, el.id, attr(el, "aria-label"), attr(el, "placeholder"), labelText(el)].join(" ").replace(/[_-]+/g, " ")) ? "card" : "password";
      if (outside) keep(el, kind);
      return kind;
    }
    if (SECRET_AUTOCOMPLETE.test(auto)) return "code";
    if (!["text", "tel", "number", "search", "email", ""].includes(type)) return null;
    const words = [el.name, el.id, attr(el, "aria-label"), attr(el, "placeholder"), labelText(el)].join(" ").replace(/[_-]+/g, " ");
    if (!SECRET_NAME.test(words)) return codeBox(el) ? "code" : null;
    return /card|cvv|cvc|csc/i.test(words) ? "card" : "code";
  };

  // ---- roles and names ----
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio", range: "slider",
    number: "spinbutton", search: "searchbox", file: "file", color: "color", date: "date", "datetime-local": "date", month: "date", time: "date", week: "date",
  };
  const TAG_ROLES = {
    A: (el) => (el.hasAttribute("href") ? "link" : null), BUTTON: () => "button", SELECT: (el) => (el.multiple ? "listbox" : "combobox"),
    TEXTAREA: () => "textbox", SUMMARY: () => "disclosure", IMG: () => "img", H1: () => "heading", H2: () => "heading", H3: () => "heading",
    H4: () => "heading", H5: () => "heading", H6: () => "heading", DIALOG: () => "dialog", OPTION: () => "option", IFRAME: () => "frame",
    VIDEO: () => "video", AUDIO: () => "audio", CANVAS: () => "canvas", PROGRESS: () => "progressbar", METER: () => "meter",
    INPUT: (el) => (el.type === "hidden" ? null : el.type === "password" ? "password" : INPUT_ROLES[el.type] || "textbox"),
  };
  const CONTROLS = new Set([
    "button", "link", "checkbox", "radio", "switch", "slider", "spinbutton", "searchbox", "textbox", "password", "combobox", "listbox", "option", "tab",
    "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "disclosure", "file", "color", "date", "gridcell", "video", "audio", "canvas", "clickable",
  ]);
  // Named only when they say something: a frame for what follows.
  const MARKS = new Set(["heading", "dialog", "alertdialog", "alert", "status", "img", "progressbar", "meter", "frame"]);
  const roleOf = (el) => {
    const given = (attr(el, "role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (given && given !== "presentation" && given !== "none" && (CONTROLS.has(given) || MARKS.has(given))) return given;
    const native = TAG_ROLES[el.tagName]?.(el) ?? null;
    if (native) return native;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
    return null;
  };
  const textOf = (el, max = 200, all = false) => {
    let out = "";
    const walk = (node) => {
      if (out.length > max * 2) return;
      if (node.nodeType === 3) { out += node.data; return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
      if (!all && attr(node, "aria-hidden") === "true") return;
      if (tag === "IMG" || attr(node, "role") === "img") { out += " " + (attr(node, "alt") || attr(node, "aria-label") || "") + " "; return; }
      if (tag === "svg" || tag === "SVG") { out += " " + (node.querySelector("title")?.textContent || attr(node, "aria-label") || "") + " "; return; }
      if (node !== el && !visible(node)) return;
      const block = /^(DIV|P|LI|TR|H[1-6]|BR|SECTION|TD|TH)$/.test(tag);
      if (block) out += " ";
      for (const child of (node.shadowRoot || node).childNodes) walk(child);
      if (block) out += " ";
    };
    walk(el);
    return clean(out, max);
  };
  const byIdRefs = (el, refs) => refs.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)).filter(Boolean).map((n) => textOf(n)).join(" ");
  function labelText(el) {
    return el.labels && el.labels.length ? clean([...el.labels].map((l) => textOf(l)).join(" ")) : "";
  }
  const nameOf = (el, role) => {
    const by = attr(el, "aria-labelledby");
    let name = by ? byIdRefs(el, by) : "";
    name = name || attr(el, "aria-label") || "";
    if (!name && el.labels) name = labelText(el);
    if (!name && el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) name = el.value || (el.type === "submit" ? "Submit" : el.type === "reset" ? "Reset" : "");
    if (!name) name = attr(el, "alt") || "";
    const field = role === "textbox" || role === "searchbox" || role === "combobox" || role === "listbox" || role === "spinbutton" || role === "password" || role === "date";
    if (!name && !field) name = textOf(el);
    if (!name) name = attr(el, "title") || attr(el, "placeholder") || attr(el, "aria-placeholder") || "";
    if (!name && field) name = attr(el, "name") || "";
    return clean(name, 160);
  };
  const valueOf = (el, role) => {
    if (secretKind(el)) return el.value ? "(filled in, hidden)" : "";
    if (el instanceof HTMLSelectElement) return clean([...el.selectedOptions].map((o) => o.label || o.text).join(", "), 120);
    if (el instanceof HTMLInputElement) {
      if (["checkbox", "radio", "button", "submit", "reset", "image"].includes(el.type)) return null;
      if (el.type === "file") return clean([...el.files].map((f) => f.name).join(", "), 120);
      return clean(el.value, 400);
    }
    if (el instanceof HTMLTextAreaElement) return clean(el.value, 400);
    if (role === "textbox" && el.isContentEditable) return textOf(el, 400);
    if (role === "slider" || role === "progressbar" || role === "meter" || role === "spinbutton") return attr(el, "aria-valuetext") || attr(el, "aria-valuenow") || (el.value !== undefined ? String(el.value) : null);
    if (role === "combobox" && el.tagName !== "INPUT") return null;
    return null;
  };
  const statesOf = (el, role) => {
    const out = [], on = (name) => attr(el, name) === "true";
    if (el.disabled || on("aria-disabled") || el.closest?.("fieldset:disabled")) out.push("disabled");
    if (el.checked === true || on("aria-checked")) out.push("checked");
    else if (el.indeterminate || attr(el, "aria-checked") === "mixed") out.push("mixed");
    else if (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) out.push("not checked");
    if (on("aria-selected")) out.push("selected");
    if (on("aria-pressed")) out.push("pressed");
    const expanded = attr(el, "aria-expanded");
    if (expanded === "true" || (role === "disclosure" && el.parentElement?.open)) out.push("expanded");
    else if (expanded === "false" || role === "disclosure") out.push("collapsed");
    if (el.required || on("aria-required")) out.push("required");
    if (on("aria-invalid") || (el.matches?.(":user-invalid") ?? false)) out.push("invalid");
    if (el.readOnly || on("aria-readonly")) out.push("read-only");
    const current = attr(el, "aria-current");
    if (current && current !== "false") out.push("current");
    if (deepActive() === el && el !== document.body) out.push("focused");
    return out;
  };
  function deepActive() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  // ---- the page as a list ----
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "BASE"]);
  const INLINE = new Set(["A", "ABBR", "B", "BDI", "BDO", "CITE", "CODE", "DATA", "DFN", "EM", "I", "KBD", "MARK", "Q", "S", "SAMP", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR", "FONT", "LABEL"]);
  // [kind, id, role, name, value, states, extra, box]. Text rows have no id.
  const snapshot = ({ nodes = 40000, rows = 4000 } = {}) => {
    const out = [], vw = innerWidth, vh = innerHeight;
    let text = "", seen = 0, truncated = false, modal = 0;
    const flush = () => {
      const line = clean(text, 400);
      text = "";
      if (line && /[\p{L}\p{N}\p{S}]/u.test(line)) out.push(modal ? { r: "text", n: line, m: true } : { r: "text", n: line });
    };
    const push = (el, role, name) => {
      flush();
      const row = { i: idOf(el), r: role, n: name, b: rectOf(el) };
      const value = valueOf(el, role), states = statesOf(el, role);
      if (value !== null && value !== "" && value !== name) row.v = value;
      if (states.length) row.s = states;
      if (role === "heading") row.l = Number(attr(el, "aria-level") || el.tagName[1]) || 2;
      if (role === "link" && el.href) row.h = el.href.length > 1000 ? el.href.slice(0, 1000) + "…" : el.href;
      if (el instanceof HTMLSelectElement) row.o = [...el.options].slice(0, 12).map((o) => clean(o.label || o.text, 40)), row.c = el.options.length;
      if (secretKind(el)) row.x = secretKind(el);
      if (modal) row.m = true;
      const [x, y, w, h] = row.b;
      row.p = x < vw && y < vh && x + w > 0 && y + h > 0;
      out.push(row);
    };
    const children = (el) => (el.shadowRoot ? el.shadowRoot.childNodes : el.tagName === "SLOT" && el.assignedNodes().length ? el.assignedNodes() : el.childNodes);
    const walk = (node, pointer, inside) => {
      if (truncated) return;
      if (++seen > nodes || out.length >= rows) { truncated = true; return; }
      if (node.nodeType === 3) { if (!inside) text += node.data; return; }
      if (node.nodeType !== 1 || SKIP.has(node.tagName)) return;
      const shown = visible(node);
      // `display: contents` boxes report themselves hidden while their children show.
      if (!shown && getComputedStyle(node).display !== "contents") return;
      let role = roleOf(node), hand = pointer;
      if (!role && !inside && !INLINE.has(node.tagName)) {
        hand = getComputedStyle(node).cursor === "pointer";
        // A plain box that acts like a button: it starts a pointer cursor and holds no real control.
        if (hand && !pointer && !node.querySelector("a[href],button,input,select,textarea,[role],[tabindex]")) role = "clickable";
      }
      if (!role && !inside && node.hasAttribute("tabindex") && node.tabIndex >= 0 && !node.querySelector("a[href],button,input,select,textarea")) role = "clickable";
      const block = !INLINE.has(node.tagName);
      if (role && CONTROLS.has(role)) {
        const r = node.getBoundingClientRect(), name = nameOf(node, role);
        // A box styled away behind its label is still what the label works; list it.
        const tiny = r.width < 2 || r.height < 2;
        const kept = !tiny || node instanceof HTMLInputElement || node.labels?.length;
        if (kept && (name || role !== "clickable")) {
          push(node, role, name);
          if (role === "gridcell" || role === "treeitem" || role === "option" || role === "video" || role === "audio") return role === "gridcell" || role === "treeitem" ? each(node, hand, true) : undefined;
          // Its name already says its text; look inside only for controls nested in it.
          if (node instanceof HTMLSelectElement || node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || role === "textbox") return;
          return each(node, hand, true);
        }
      } else if (role && MARKS.has(role) && !inside) {
        const name = nameOf(node, role);
        if (role === "heading") { if (name) push(node, role, name); return each(node, hand, true); }
        if (role === "img") { if (name) push(node, role, name); return; }
        if (role === "frame") { push(node, role, clean(attr(node, "title") || attr(node, "name") || "", 80)); return; }
        if (role === "progressbar" || role === "meter") { push(node, role, name); return; }
        if (role === "dialog" || role === "alertdialog") {
          flush();
          modal++;
          push(node, role, clean(attr(node, "aria-label") || (attr(node, "aria-labelledby") ? byIdRefs(node, attr(node, "aria-labelledby")) : ""), 120));
          each(node, hand, inside);
          flush();
          modal--;
          return;
        }
      }
      if (block && !inside) flush();
      // A label's words are already its control's name.
      each(node, hand, inside || (node.tagName === "LABEL" && !!node.control && visible(node.control)));
      if (block && !inside) flush();
    };
    const each = (el, pointer, inside) => { for (const child of children(el)) walk(child, pointer, inside); };
    if (document.body) walk(document.body, false, false);
    flush();
    const doc = document.scrollingElement || document.documentElement;
    return { url: location.href, title: document.title, rows: out, truncated, view: [vw, vh], scroll: [Math.round(scrollX), Math.round(scrollY), doc?.scrollWidth || 0, doc?.scrollHeight || 0], ready: document.readyState };
  };

  // ---- reading ----
  // The page as plain reading text: headings, paragraphs, list items, table rows, links with their address.
  const text = ({ id = null, links = false } = {}) => {
    const root = id ? get(id) : document.body;
    if (!root) return null;
    let out = "";
    const line = () => { if (out && !out.endsWith("\n")) out += "\n"; };
    const walk = (node, pre) => {
      if (out.length > 2_000_000) return;
      if (node.nodeType === 3) {
        const data = pre ? node.data : node.data.replace(/\s+/g, " ");
        out += out.endsWith("\n") || !out ? data.replace(pre ? /$^/ : /^ /, "") : data;
        return;
      }
      if (node.nodeType !== 1 || SKIP.has(node.tagName) || node.tagName === "svg") return;
      if (!visible(node) && getComputedStyle(node).display !== "contents") return;
      const tag = node.tagName;
      if (tag === "BR") { out += "\n"; return; }
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        const value = valueOf(node, roleOf(node));
        if (value) out += ` [${nameOf(node, roleOf(node))}: ${value}] `;
        return;
      }
      if (tag === "IMG") { const alt = attr(node, "alt"); if (alt) out += `[image: ${clean(alt, 120)}]`; return; }
      const block = !INLINE.has(tag) && tag !== "TD" && tag !== "TH" && tag !== "BUTTON";
      if (block) line();
      if (/^H[1-6]$/.test(tag)) out += "#".repeat(Number(tag[1])) + " ";
      if (tag === "LI") out += "- ";
      const start = out.length;
      for (const child of (node.shadowRoot ? node.shadowRoot.childNodes : node.tagName === "SLOT" && node.assignedNodes().length ? node.assignedNodes() : node.childNodes)) walk(child, pre || tag === "PRE");
      if (links && tag === "A" && node.href && out.length > start) out += ` (${node.href})`;
      if (tag === "TD" || tag === "TH") out += " | ";
      if (block) line();
    };
    walk(root, false);
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  };
  const has = (needle) => {
    needle = needle.toLowerCase();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode()); ) {
      if (node.data.toLowerCase().includes(needle) && node.parentElement && !SKIP.has(node.parentElement.tagName) && visible(node.parentElement)) return true;
    }
    for (const el of document.querySelectorAll("input,textarea,[aria-label],[placeholder],[title],img[alt],button,a,[role]")) {
      if (!visible(el)) continue;
      const role = roleOf(el);
      if (!role) continue;
      if (nameOf(el, role).toLowerCase().includes(needle) || (!secretKind(el) && (valueOf(el, role) || "").toLowerCase().includes(needle))) return true;
    }
    // Text split over several elements, such as "3 <b>items</b>".
    return (document.body?.innerText || "").replace(/\s+/g, " ").toLowerCase().includes(needle);
  };

  // ---- what the user typed for the page ----
  // Drawn as dots whatever the page turns the box into, in the agent's screenshots and in the live view.
  const DOTS = "-webkit-text-security";
  const masked = new WeakSet();
  const mask = (el) => {
    if (el.type !== "password" && el.style.getPropertyValue(DOTS) !== "disc") el.style.setProperty(DOTS, "disc", "important");
  };
  const remask = new MutationObserver((changes) => changes.forEach((change) => mask(change.target)));
  // Called before the value goes in. Answers the boxes of a code that is split over one for each character, from this one on.
  const hide = (id, kind) => {
    const el = get(id);
    if (!el) return null;
    const split = el.maxLength === 1, boxes = split ? siblings(el).filter((box) => box.maxLength === 1) : [el];
    for (const box of boxes) {
      keep(box, kind);
      masked.add(box);
      mask(box);
      remask.observe(box, { attributes: true, attributeFilter: ["type", "style"] });
    }
    return split ? boxes.slice(boxes.indexOf(el)).map(idOf) : [];
  };
  const filled = (id) => { const el = get(id); return el ? !!el.value : null; };
  // Before a picture: cover every secret box the page shows in the clear, and say whether a password stands elsewhere on it.
  let covered = [];
  const cover = (passwords) => {
    if (!outside) return false;
    for (const el of document.querySelectorAll("input,textarea")) if (el.value && (el.type === "password" || passwords.includes(el.value))) keep(el, "password");
    for (const ref of keptRefs) {
      const el = ref.deref();
      if (!el?.isConnected || masked.has(el) || el.type === "password" || !el.value) continue;
      covered.push([el, el.style.getPropertyValue(DOTS), el.style.getPropertyPriority(DOTS)]);
      mask(el);
    }
    return passwords.length > 0 && repeats(passwords);
  };
  const uncover = () => {
    for (const [el, value, priority] of covered) el.style.setProperty(DOTS, value, priority);
    covered = [];
  };
  const repeats = (values) => { const all = text() || ""; return values.some((value) => all.includes(value)); };

  // ---- acting ----
  const describe = (el, extra) => ({ role: roleOf(el) || el.tagName.toLowerCase(), name: nameOf(el, roleOf(el)), ...extra });
  // Card details shown in this document, or a shown frame that names payment while its own document is still empty.
  const cardPresent = () =>
    [...document.querySelectorAll("input,textarea")].some((f) => visible(f) && secretKind(f) === "card") ||
    [...document.querySelectorAll("iframe")].some((f) => {
      const r = f.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2 && f.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && /payment/i.test([attr(f, "title"), attr(f, "name"), attr(f, "allow")].join(" "));
    });
  const frameShown = (id) => {
    const el = get(id);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  const SENDS = ["submit", "image"];
  const unescaped = (text) => { try { return decodeURIComponent(text); } catch { return text; } };
  // A link that opens an address and does nothing else, as far as its markup tells. A place on this page counts when it is there.
  const opens = (el) => {
    if (!(el instanceof HTMLAnchorElement) || !/^https?:$/.test(el.protocol)) return false;
    if (["onclick", "data-method", "data-turbo-method", "data-confirm", "data-remote"].some((name) => el.hasAttribute(name))) return false;
    if (!el.href.includes("#") || el.href.split("#")[0] !== location.href.split("#")[0]) return true;
    const place = unescaped(el.hash.slice(1));
    return !!place && !!(document.getElementById(place) || document.getElementsByName(place)[0]);
  };
  // A plain box that acts like a button. What lies in a label works its field instead.
  const drawn = (el) => !el.closest("label") && (getComputedStyle(el).cursor === "pointer" || el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0));
  // The control a place belongs to: the nearest real one around it, or the widest drawn one that still reads as a label.
  const controlOf = (el) => {
    let box = null;
    for (let n = el; n && n !== document.body; n = n.parentElement || n.getRootNode().host) {
      const role = roleOf(n);
      if (role && CONTROLS.has(role)) return box && (role === "gridcell" || role === "treeitem") ? box : n;
      if (drawn(n) && textOf(n, 61).length <= 60) box = n;
    }
    // Text of a label works its field.
    return box || el.closest("label")?.control || el;
  };
  // A notice about cookies: a panel that floats over the page, or a frame of its own, with nothing to fill in.
  const COOKIES = /cookie|куки|クッキー|쿠키|คุกกี้|ملفات تعريف الارتباط|कुकी/i;
  const inCookies = (el) => {
    for (let n = el.parentElement || el.getRootNode().host; n; n = n.parentElement || n.getRootNode().host) {
      const floats = n === document.body ? window !== top : ["fixed", "sticky"].includes(getComputedStyle(n).position) || /^(alert)?dialog$/.test(attr(n, "role") || "") || n.tagName === "DIALOG";
      if (!floats) continue;
      const says = textOf(n, 4000);
      return says.length > 60 && says.length < 4000 && COOKIES.test(says) && !n.querySelector("textarea,select,input:not([type=checkbox],[type=radio],[type=hidden],[type=button],[type=submit])");
    }
    return false;
  };
  // What a gesture on this element can set off. Facts are only ever added; what cannot be told is left for the caller to
  // treat as the sensitive case.
  const facts = (id) => {
    const el = id ? get(id) : deepActive();
    if (!el) return null;
    const hit = controlOf(el);
    const button = hit instanceof HTMLButtonElement || (hit instanceof HTMLInputElement && ["submit", "image", "button"].includes(hit.type));
    const form = hit.form || hit.closest("form");
    const fields = [...(form || document).querySelectorAll("input,textarea")].filter((f) => visible(f));
    const role = roleOf(hit) || (drawn(hit) ? "clickable" : hit.tagName.toLowerCase());
    const type = hit instanceof HTMLButtonElement || hit instanceof HTMLInputElement ? hit.type : "";
    const words = textOf(hit, 160), all = textOf(hit, 160, true);
    const sends = form && [...form.querySelectorAll("button,input"), ...form.elements].find((f) => f.form === form && SENDS.includes(f.type));
    const cardHere = fields.some((f) => secretKind(f) === "card");
    return describe(hit, {
      role, words, drawn: all === words ? "" : all, lang: hit.closest("[lang]")?.lang || document.documentElement.lang || "",
      tag: hit.tagName, opens: opens(hit), button,
      submits: !!form && SENDS.includes(type),
      default: sends && !sends.disabled ? [nameOf(sends, "button"), textOf(sends, 160, true)] : null,
      form: !!form, method: form ? (type === "submit" && attr(hit, "formmethod")) || attr(form, "method") || "get" : null,
      search: !!form && !cardHere && (form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]")),
      secret: secretKind(el), editable: el.isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color"].includes(el.type)),
      password: fields.some((f) => (form || !f.form) && (secretKind(f) === "password" || secretKind(f) === "code")),
      card: cardPresent(),
      cookies: button && inCookies(hit),
      multiline: el instanceof HTMLTextAreaElement || el.isContentEditable, disabled: !!el.disabled || attr(el, "aria-disabled") === "true",
      checked: hit.checked ?? attr(hit, "aria-checked") === "true", file: el instanceof HTMLInputElement && el.type === "file", multiple: !!el.multiple, select: el instanceof HTMLSelectElement,
    });
  };
  const frame = () => new Promise((done) => { let hit = false; const go = () => { if (!hit) { hit = true; done(); } }; requestAnimationFrame(go); setTimeout(go, 50); });
  const composedContains = (outer, inner) => { for (let n = inner; n; n = n.parentNode || n.host || n.assignedSlot) if (n === outer) return true; return false; };
  // Shown at its middle, not clipped by a panel that scrolls.
  const onTop = (el) => {
    const r = el.getBoundingClientRect(), hit = (el.getRootNode().elementFromPoint ? el.getRootNode() : document).elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && composedContains(el, hit);
  };
  // Bring the element into view, wait until it stops moving, and answer the point to press with what covers it, if anything.
  const aim = async (id) => {
    let el = get(id);
    if (!el) return { gone: true };
    if (!visible(el)) {
      return { hidden: true };
    }
    // A native box hidden behind a styled label is worked through the label.
    const size = (e) => { const r = e.getBoundingClientRect(); return r.width >= 2 && r.height >= 2; };
    if ((!size(el) || getComputedStyle(el).opacity === "0") && el.labels?.length && size(el.labels[0])) el = el.labels[0];
    // What is on screen stays where it is, for whoever watches and for drags between two places.
    const start = el.getBoundingClientRect();
    if (window !== top || start.top < 0 || start.left < 0 || start.bottom > innerHeight || start.right > innerWidth || !onTop(el)) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    let last = "";
    for (let i = 0; i < 20; i++) {
      await frame();
      const now = JSON.stringify(rectOf(el));
      if (now === last) break;
      last = now;
    }
    if (!el.isConnected) return { gone: true };
    // An inline link that wraps has several boxes; its middle can be empty space.
    const boxes = [...el.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    if (!boxes.length) return { hidden: true };
    const root = el.getRootNode();
    let cover = null;
    for (const box of boxes) {
      const left = Math.max(box.left, 0), top = Math.max(box.top, 0), right = Math.min(box.right, innerWidth), bottom = Math.min(box.bottom, innerHeight);
      if (right - left < 1 || bottom - top < 1) continue;
      for (const [fx, fy] of [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.2], [0.5, 0.8]]) {
        const x = left + (right - left) * fx, y = top + (bottom - top) * fy;
        let hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
        while (hit?.shadowRoot && !composedContains(el, hit)) { const deeper = hit.shadowRoot.elementFromPoint(x, y); if (!deeper || deeper === hit) break; hit = deeper; }
        if (hit && (composedContains(el, hit) || hit.closest?.("label")?.control === el)) return { x, y, view: [innerWidth, innerHeight], box: rectOf(el), facts: facts(id), under: facts(idOf(hit)) };
        cover = cover || hit;
      }
    }
    const blocker = cover && (cover.closest("dialog,[role=dialog],[aria-modal=true]") || cover);
    return { covered: blocker ? describe(blocker, { id: idOf(blocker) }) : { role: "something", name: "" } };
  };
  const boxOf = (id) => { const el = get(id); if (!el) return null; el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }); return rectOf(el); };
  const valueNow = (id) => { const el = get(id); return !el || secretKind(el) ? null : el.isContentEditable ? textOf(el, 2000) : el.value ?? null; };
  // A place of the document on the screen, scrolled to when it is not.
  const reveal = (left, top) => {
    const x = left - scrollX, y = top - scrollY;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) scrollTo({ left: Math.max(0, left - innerWidth / 2), top: Math.max(0, top - innerHeight / 2), behavior: "instant" });
    return [left - scrollX, top - scrollY];
  };
  // Where a frame's content sits on this page's screen, and how wide the content is in its own units.
  const frameBox = (id) => {
    const el = get(id);
    if (!el) return [0, 0, 0, 0];
    const r = el.getBoundingClientRect(), s = getComputedStyle(el), n = (v) => parseFloat(v) || 0;
    // A transform scales the borders with the box.
    const k = el.offsetWidth ? r.width / el.offsetWidth : 1;
    const own = el.clientWidth - n(s.paddingLeft) - n(s.paddingRight);
    return [r.left + (el.clientLeft + n(s.paddingLeft)) * k, r.top + (el.clientTop + n(s.paddingTop)) * k, own * k, own];
  };
  // What a gesture at this place lands on.
  const at = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) { const deeper = hit.shadowRoot.elementFromPoint(x, y); if (!deeper || deeper === hit) break; hit = deeper; }
    return hit && hit !== document.documentElement ? { id: idOf(hit), facts: facts(idOf(hit)) } : null;
  };
  const focusField = (id, replace) => {
    const el = get(id);
    if (!el) return "gone";
    el.focus({ preventScroll: false });
    const active = deepActive();
    if (active !== el && !el.contains(active)) return "unfocusable";
    if (el.isContentEditable) {
      const range = document.createRange(), selection = getSelection();
      range.selectNodeContents(el);
      if (!replace) range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      return "ok";
    }
    if (typeof el.select === "function") {
      if (replace) el.select();
      else try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* number and email boxes have no caret API */ }
    }
    return "ok";
  };
  const fire = (el) => { el.dispatchEvent(new Event("input", { bubbles: true, composed: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
  // Selects, sliders, dates and colors are set as a person would leave them; the page hears the same events.
  const setValue = (id, value) => {
    const el = get(id);
    if (!el) return { error: "gone" };
    if (el.disabled) return { error: "It is disabled." };
    if (el instanceof HTMLSelectElement) {
      const wanted = (Array.isArray(value) ? value : [value]).map((v) => String(v).trim().toLowerCase()), options = [...el.options];
      const picked = wanted.map((w) => options.find((o) => o.label.trim().toLowerCase() === w) || options.find((o) => o.value.toLowerCase() === w) || options.find((o) => o.label.toLowerCase().includes(w)));
      if (picked.some((o) => !o)) return { error: `No such choice. It has: ${options.slice(0, 20).map((o) => clean(o.label, 40)).join(", ")}${options.length > 20 ? ` and ${options.length - 20} more` : ""}.` };
      if (picked.some((o) => o.disabled)) return { error: "That choice is disabled." };
      if (picked.length > 1 && !el.multiple) return { error: "It takes one choice." };
      for (const option of options) option.selected = picked.includes(option);
      fire(el);
      return { value: valueOf(el, "combobox") };
    }
    if (el instanceof HTMLInputElement && ["range", "date", "datetime-local", "month", "time", "week", "color", "number"].includes(el.type)) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, String(value));
      if (String(value) !== "" && el.value === "") return { error: `It takes a value like ${{ date: "2026-10-31", "datetime-local": "2026-10-31T14:30", month: "2026-10", time: "14:30", week: "2026-W44" }[el.type] || "a number"}.` };
      fire(el);
      return { value: el.value };
    }
    return { error: "typed" };
  };
  const scrollBy = (id, direction, amount) => {
    const start = id ? get(id) : null;
    if (id && !start) return { error: "gone" };
    const across = direction === "left" || direction === "right", sign = direction === "up" || direction === "left" ? -1 : 1;
    const scrolls = (el) => { const s = getComputedStyle(el), o = across ? s.overflowX : s.overflowY; return /auto|scroll|overlay/.test(o) && (across ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight); };
    let el = start;
    while (el && !scrolls(el)) el = el.parentElement || el.getRootNode().host || null;
    const page = document.scrollingElement || document.documentElement;
    // With no element named, a page that scrolls inside a panel scrolls that panel.
    if (!el && !start && page.scrollHeight <= page.clientHeight + 1) el = [...document.querySelectorAll("main,[role=main],div,section")].filter((e) => scrolls(e) && visible(e)).sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0] || null;
    const box = el || page, size = across ? box.clientWidth : box.clientHeight, before = across ? box.scrollLeft : box.scrollTop;
    const by = amount === "end" ? sign * 1e9 : sign * Math.round(size * 0.85) * (amount || 1);
    box.scrollBy({ [across ? "left" : "top"]: by, behavior: "instant" });
    const after = across ? box.scrollLeft : box.scrollTop, max = (across ? box.scrollWidth : box.scrollHeight) - size;
    return { moved: Math.round(after - before), at: max > 0 ? Math.round((after / max) * 100) : 100 };
  };
  // Resolves once the page has been still for `still` ms, or after `cap` ms.
  const quiet = (still, cap) => new Promise((done) => {
    let timer = 0;
    const end = () => { clearTimeout(timer); clearTimeout(stop); watch.disconnect(); done(true); };
    const again = () => { clearTimeout(timer); timer = setTimeout(end, still); };
    const watch = new MutationObserver(again), stop = setTimeout(end, cap);
    watch.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    again();
  });
  const state = () => {
    const doc = document.scrollingElement || document.documentElement;
    return { view: [innerWidth, innerHeight], scroll: [scrollX, scrollY, doc?.scrollWidth || 0, doc?.scrollHeight || 0] };
  };
  const active = () => document.hasFocus() && deepActive()?.tagName !== "IFRAME";
  globalThis.__koko = { snapshot, text, has, facts, cardPresent, frameShown, aim, focusField, setValue, scrollBy, quiet, state, active, at, frameBox, boxOf, valueNow, reveal, element: get, idOf, hide, filled, cover, uncover, repeats };
})();
