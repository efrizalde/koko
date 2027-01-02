---
version: alpha
name: Koko
description: >-
  Design system for Koko, a local-first workbench for coding agents. One
  shared visual language across the native desktop app (GPUIX) and the
  mobile app (Expo): carbon-and-bone neutrals, colour reserved for state,
  surface steps instead of shadows, and motion that stays out of the way.
  Tokens below are the observed values from the shipping apps; the prose
  explains how they are applied. Platform sections record where desktop
  and mobile deliberately diverge.
colors:
  light:
    primary: "#151515"
    on-primary: "#FFFFFF"
    accent: "#0169CC"
    accent-mobile: "#0969DA"
    accent-ink: "#0160BD"
    accent-soft: "#EAF3FF"
    brand-accent: "#526d28"
    background: "#F1F0EA"
    grouped: "#F2F2F7"
    surface: "#FFFFFF"
    card: "#F4F4F5"
    raised: "#F2F2F2"
    ink: "#151515"
    secondary: "#666666"
    muted: "#777777"
    line: "#E5E5E5"
    positive: "#008A38"
    negative: "#BA2623"
    negative-soft: "#FCEBEA"
    warning: "#856014"
    warning-soft: "#FAF2DF"
    code: "#F5F5F5"
    desktop-frame: "#DEDCD6"
    desktop-sidebar: "#E7E6E0"
    desktop-panel: "#F4F3EF"
    desktop-popover: "#FFFFFF"
  dark:
    primary: "#D8F795"
    on-primary: "#141414"
    accent: "#D8F795"
    accent-mobile: "#D8F795"
    accent-ink: "#D8F795"
    accent-soft: "#363F27"
    brand-accent: "#D8F795"
    background: "#151515"
    grouped: "#111111"
    surface: "#202020"
    card: "#232325"
    raised: "#2B2B2B"
    ink: "#F1F0EA"
    secondary: "#B3B3B3"
    muted: "#999999"
    line: "#333333"
    positive: "#40C977"
    negative: "#FA423E"
    negative-soft: "#3A2222"
    warning: "#DFBD7C"
    warning-soft: "#383024"
    code: "#222222"
    desktop-frame: "#2A2A2A"
    desktop-sidebar: "#1E1E1E"
    desktop-panel: "#171717"
    desktop-popover: "#2E2E2E"
typography:
  desktop:
    ui:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 14px
      fontWeight: 400
      lineHeight: 20px
    ui-medium:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 14px
      fontWeight: 500
      lineHeight: 20px
    label-sm:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 12px
      fontWeight: 500
      lineHeight: 16px
    label-md:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 13px
      fontWeight: 500
      lineHeight: 18px
    transcript:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 14px
      fontWeight: 400
      lineHeight: 22.75px
    meta:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 12px
      fontWeight: 400
      lineHeight: 19.5px
    code:
      fontFamily: "Geist Mono, JetBrains Mono, SF Mono, Menlo, monospace"
      fontSize: 13px
      fontWeight: 400
      lineHeight: 21.125px
    sheet-title:
      fontFamily: "Geist, SF Pro, Segoe UI Variable Text, system-ui"
      fontSize: 20px
      fontWeight: 600
      lineHeight: 20px
  mobile:
    large-title:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 34px
      fontWeight: 700
      lineHeight: 41px
      letterSpacing: -0.4px
    title:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 22px
      fontWeight: 600
      lineHeight: 28px
      letterSpacing: -0.3px
    headline:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 17px
      fontWeight: 600
      lineHeight: 22px
      letterSpacing: -0.2px
    body:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 17px
      fontWeight: 400
      lineHeight: 24px
      letterSpacing: -0.2px
    prose:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 17px
      fontWeight: 400
      lineHeight: 26px
      letterSpacing: -0.2px
    label:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 15px
      fontWeight: 500
      lineHeight: 20px
      letterSpacing: -0.1px
    footnote:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 13px
      fontWeight: 400
      lineHeight: 18px
    caption:
      fontFamily: "SF Pro, Roboto, system-ui"
      fontSize: 12px
      fontWeight: 400
      lineHeight: 16px
    code:
      fontFamily: "ui-monospace, SF Mono, monospace"
      fontSize: 13px
      fontWeight: 400
      lineHeight: 20px
rounded:
  desktop:
    xs: 5px
    sm: 8px
    md: 9px
    lg: 11px
    xl: 13px
    picker: 10.4px
    card: 12px
    composer: 19.2px
    pill: 999px
  mobile:
    xs: 6px
    sm: 10px
    md: 14px
    lg: 20px
    xl: 28px
    full: 999px
spacing:
  2xs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  2xl: 32px
  3xl: 48px
motion:
  hover:
    duration: 90ms
    timingFunction: "cubic-bezier(0.4, 0, 0.2, 1)"
  state-change:
    duration: 150ms
    timingFunction: "cubic-bezier(0.23, 1, 0.32, 1)"
  surface-enter:
    duration: 250ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  surface-exit:
    duration: 150ms
    timingFunction: "cubic-bezier(0.23, 1, 0.32, 1)"
  disclosure:
    duration: 220ms
    timingFunction: "cubic-bezier(0.32, 0.72, 0, 1)"
  press:
    duration: 120ms
    timingFunction: "cubic-bezier(0.23, 1, 0.32, 1)"
components:
  button-primary:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.on-primary}"
    typography: "{typography.desktop.label-md}"
    rounded: "{rounded.desktop.md}"
    height: 28px
    padding: 12px
  button-primary-light:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.on-primary}"
    typography: "{typography.desktop.label-md}"
    rounded: "{rounded.desktop.md}"
    height: 28px
    padding: 12px
  button-secondary:
    backgroundColor: "{colors.dark.raised}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.desktop.label-md}"
    rounded: "{rounded.desktop.md}"
    height: 28px
    padding: 12px
  button-mobile-prominent:
    backgroundColor: "{colors.dark.primary}"
    textColor: "{colors.dark.on-primary}"
    typography: "{typography.mobile.label}"
    rounded: "{rounded.mobile.md}"
    height: 48px
    padding: 20px
  button-mobile-tinted:
    backgroundColor: "{colors.dark.accent-soft}"
    textColor: "{colors.dark.accent-mobile}"
    typography: "{typography.mobile.label}"
    rounded: "{rounded.mobile.full}"
    height: 36px
    padding: 14px
  field:
    backgroundColor: "{colors.dark.raised}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.desktop.ui}"
    rounded: "{rounded.desktop.md}"
    height: 28px
    padding: 12px
  chip:
    backgroundColor: "{colors.dark.raised}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.desktop.label-md}"
    rounded: "{rounded.desktop.pill}"
    height: 28px
    padding: 12px
  card:
    backgroundColor: "{colors.dark.card}"
    textColor: "{colors.dark.ink}"
    rounded: "{rounded.desktop.xl}"
    padding: 13px
  menu:
    backgroundColor: "{colors.dark.desktop-popover}"
    textColor: "{colors.dark.ink}"
    rounded: "{rounded.desktop.picker}"
    padding: 4px
  list-row:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
    typography: "{typography.mobile.body}"
    rounded: "{rounded.mobile.md}"
    height: 44px
    padding: 16px
  composer:
    backgroundColor: "{colors.dark.desktop-frame}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.desktop.ui}"
    rounded: "{rounded.desktop.composer}"
    padding: 14px
  user-bubble:
    backgroundColor: "{colors.dark.raised}"
    textColor: "{colors.dark.ink}"
    typography: "{typography.mobile.body}"
    rounded: "{rounded.mobile.lg}"
    padding: 14px
---

# Koko Design System

## Overview

**Creative North Star: "The quiet workbench."** Koko is a tool people sit
inside for hours while agents work. The interface stays calm and
near-monochrome (carbon `#151515` and bone `#F1F0EA` carry almost every
surface) so that the one thing that moves, changes colour, or asks for
attention is the thing that needs the person. Colour is information, never
decoration.

This document records the design system as observed in the shipping apps:
the desktop app in `apps/gpuix` (GPUIX, a native renderer; no DOM, no CSS
cascade) and the mobile app in `apps/mobile` (Expo / React Native).
Token values in the frontmatter are normative; the prose explains how they
are applied. Where desktop and mobile deliberately diverge, both values
are recorded and the divergence is named. Anything not yet true of the
apps is quarantined in "Observed vs Proposed" at the end and is
non-normative.

Key characteristics:

- **Colour means state.** The commit action and every selection share one
  translucent accent tint; neutrals are ink alphas that composite over any
  surface, including translucent window material.
- **One primary per surface.** Every card, sheet, and screen has at most
  one commit action; quieter actions step down (secondary, ghost, or the
  deliberately muted agent-action style) so the primary stays findable.
- **One action, one control.** Every visible element earns its place: an
  action appears once per surface (a clickable row or title needs no extra
  Open button), and labels, badges, icons, and explanatory text never repeat
  what a neighbouring element already says. Prefer improving or removing an
  existing element over adding one; intentional duplication (such as a mobile
  swipe plus its long-press menu) stays only where it demonstrably aids
  discoverability, keyboard access, or safety.
- **Elevation is a step, not a shadow.** Resting surfaces separate by
  small surface-value steps and hairlines. Shadows belong to floating
  layers only (menus, dialogs, sheets, toasts).
- **The transcript folds work; prose carries the turn.** Tool activity
  collapses into muted summary lines. Approvals, questions, and errors
  always break through the fold.
- **Failures speak plainly.** Problem surfaces lead with a plain-language
  headline and one fix; technical detail sits behind a disclosure, never
  in the headline.
- **Platform-native where it counts.** System fonts and native controls
  on mobile, native menus and window material on desktop, OS
  accessibility settings followed live on both.

Anti-references (what Koko deliberately is not): a colourful dashboard, a
chat toy with bubbles for every message, a web page in a window frame.
Assistant prose is full-width text, not chat bubbles, on both platforms.

## Colors

The two accent roles share Koko lime in dark mode and differ in light mode.

- **Brand accent** (`brand-accent`): lime `#D8F795` in dark, olive
  `#526d28` in light. It seeds the desktop chrome theme (links, focus
  ring derivation, status colours) and appears as the dark-mode primary
  fill on mobile (`prominent`). It is Koko's identity colour. With any
  other desktop color theme, transcript waves and compaction marks use
  that theme's accent instead.
- **Interaction accent** (`accent`) uses Koko lime `#D8F795` in dark
  mode on desktop and mobile. Light mode keeps desktop blue `#0169CC`
  and mobile blue `#0969DA`. Use these for primary tints, selection,
  focus rings, switches, sliders and mobile links. Use dark marks on
  solid lime and white marks on solid blue. Charts, code, status
  indicators and user-selected colors keep their own palettes.

**The Tinted State Rule.** On desktop, primary and selected states are
translucent tints of the interaction accent (16% fill dark, 11% light,
with accent-ink labels), never solid slabs, so state reads identically
over opaque and glass surfaces. Mobile is the deliberate exception: the
one commit button per screen is a solid `primary` fill (carbon in light,
lime in dark, never pure white in dark), because a phone screen has one
thumb target that must win.

Neutrals are ink alphas on desktop (fills at 2.6–10.5% ink, borders at
4.6–11.8% ink, secondary text at ~62% ink, tertiary at ~33–40% ink) and
flat semantic hexes on mobile (`ink`, `secondary`, `muted`, `line`).
Both derive from the same carbon/bone pair, so the two apps read as one
product at a glance.

Semantic colours are shared in meaning: `positive` (diff added, success),
`negative` (diff removed, destructive), `warning`, plus soft tints
(`negative-soft`, `warning-soft`, `accent-soft`) for banners and badges.
Desktop adds task-status hues (run/review/done/urgent, oklch-derived) and
a skill purple; mobile carries equivalent task colours as local tokens.

**The One Primary Rule.** A surface gets one primary-coloured commit
action. Destructive actions are tinted or text-only; a solid red fill
exists only inside a confirmation.

## Typography

Desktop type is dense and quiet: 14px UI text as the base, 13px control
labels, 12px meta, with transcript prose at 14/22.75 and code at
13/21.125 (`apps/gpuix/src/transcript/kit.tsx`). Weights are 400/500/600;
600 is reserved for the primary action and headings. The UI face resolves
to the system face (SF Pro on macOS, Segoe UI Variable on Windows) with
bundled Geist as the fallback and Geist Mono for code
(`apps/gpuix/src/platform/fonts.ts`). Numbers in fields, clocks, and
counts use tabular figures.

Mobile type follows the platform reading scale: body and prose at 17px
(prose gets 26px leading for long answers), titles at 22/34, labels at
15/500, footnote 13, caption 12 (`apps/mobile/src/ui/theme.tsx`). Text
honours system Dynamic Type with ceilings (200% for reading roles, 160%
for chrome) and stacks an in-app 85–135% text-size multiplier on top.
Mobile renders the platform system font at runtime; mono is
`ui-monospace` / `monospace`.

**The Reading Rule.** Assistant answers are reading matter, not chat
decoration: generous leading (1.5–1.625), full width, no bubble. The
user's own messages are the only bubbles, and they reuse the composer's
surface so input and sent message read as one material.

## Layout

Desktop is built on a 28px unit: rows and controls at 24/28/32px,
radius 9px, 14px text. The window is a 46px title bar, a 52px app rail,
and one workspace card (radius 12) that owns all clipping; the thread
panel resizes 208–480px (default 256) and the dock sits right, inline or
overlay. Whole-window UI zoom (80–200%) is the density and text-size
mechanism; layout reflows, nothing is px-scaled in code. Minimum window
is 900×600 at 100% zoom.

Mobile spacing is a 4pt grid (`2/4/8/12/16/24/32/48`): items within a
group sit 8 apart, groups sit 32 apart (at least twice the inner gap).
The readable column caps at 760pt; gutters are 16pt on phones, 24pt on
wide layouts. The split shell starts where a 224pt list plus a 360pt
conversation genuinely fit on the safe-area width (584pt, with at least
400pt of safe height and no hinge or separator dividing the window), so
foldable and split-screen windows get both panes with the list narrowed to
fit and the resize handle hidden while it has no adjustment range. At 700pt
safe width and above the wider tier adds the optional inspector (380–560,
conversation minimum 480 beside it); below the split fit it is a
single-column stack. Transcript rhythm: 32 above a
turn, 12 within it, 4 for tool rows.

Both platforms share the spacing scale values; desktop writes spacing as
literals clustered on the same grid (see "Observed vs Proposed").

## Elevation & Depth

Depth is expressed as surface steps. Desktop dark steps run frame
`#2A2A2A` > sidebar `#1E1E1E` > content `#151515`, with popovers pinned
at `#2E2E2E` so floating layers lift instead of sink; light reverses the
direction. Mobile steps run `background` / `grouped` / `surface` /
`card` / `raised`. In-flow cards separate with a hairline edge and a
faint fill, not a shadow.

Shadows are reserved for floating layers and are soft and low: menus and
popovers `0 6px 24px -10px rgba(0,0,0,.30)` dark (lighter in light),
dialogs deeper, sheets two faint 5% layers. There is no shadow token
scale; recipes are per-surface and recorded in the component notes.

**The Glass Rule (desktop).** Window material has three scopes: Solid,
Sidebar only (default), and whole-window translucent. Glass surfaces
never carry an outer shadow under a fill below 85% alpha; they use a rim
plus a 1px top highlight instead. Readability floors (coat and surface
opacity minimums per variant) are computed from the colours, and Reduce
Transparency or Increase Contrast force the Solid scope over every
slider. A floating layer that opens over another floating layer (a
submenu over its parent picker, beside it as well as over it) takes the
near-opaque dense fill instead of the frost, so the layer beneath never
reads through its rows; root menus keep the frost. Mobile's equivalent material is the iOS chrome blur with a
`chrome` tint; Android uses an opaque ramp (no blur to sample).

## Shapes

Desktop radii: controls 5/8/9/11/13 by size, pickers 10.4, workspace
card 12, composer 19.2 (14 compact), pills fully round. Mobile radii
run roughly 1.5–2× larger for touch: 6/10/14/20/28, buttons capsule or
14, sheets 28 at the top.

**The Concentric Rule.** Nested surfaces are concentric: inner radius =
outer radius − padding. A menu row inside a 20-radius menu with 6pt
padding is 14; the segmented thumb is the track radius minus its 2px
inset. Borders are hairlines (1px, 0.6px on desktop seams); field edges
on desktop are inset shadows so focus never shifts layout.

## Motion & Micro-interaction

Motion is paint-only, short, and asymmetric. Entrances run 150–250ms
with a smooth-out curve, a 0.96–0.98 scale, and a 2px blur resolving to
sharp; exits are faster (120–150ms) or instant. Hover colour fades in
90ms; press feedback is an instant 0.97 scale on desktop and a 0.96
scale or highlight fill on mobile (80ms in, 200ms out). Menus grow from
their trigger corner; sheets slide with the platform drawer curve.

**The Fresh-Only Rule.** History never animates. Only fresh arrivals
(new messages, live tool rows, opened folds) animate; scrolling back
through a transcript is still. Live labels shimmer; settled ones stop.

**The Loading Rule.** Desktop and phone share one set of marks, chosen
by what is waiting. A busy control or slot shows the ring, a quarter arc
in the accent. A wait with words shows three sparkles beside its label,
with no trailing dots. An agent, tool, or task at work shows a sparkle
breathing in a ring. A first load shows breathing blocks in the shape of
what is coming; on desktop only the thread adds the ring above them. A
refresh arrow turns into the pixel ring. Known progress is a thin accent
line. Connecting shows the pixel logo with light running through it on
desktop and the pixel TV on the phone. Desktop adds pixel marks where
the drawing says something: beside "Working for", the mark is what the
agent is doing (read, search, run, edit, web, agents), and compacting,
setting up a worktree, and uploading each own one. A new mark needs a
job of its own, never decoration. Marks in the conversation take the
accent; status lists (sidebar, tasks, subagents) keep the running blue
beside green, amber, and red. Do not add another spinner: on desktop
the marks are `kit/Spinner`, `kit/Working`, `kit/PixelMark`,
`kit/Skeleton`, and `kit/PixelRefresh`.

**The Reduced-Motion Rule.** Under Reduce Motion, spatial motion
(translate, scale, blur, slide) is replaced by a short opacity fade or
nothing, on both platforms, read live from the OS setting. Mobile
springs all carry the system reduce-motion behaviour and substitute
fades for travel. Colour-only fades (hover) are not motion and stay.

Mobile motion has a physical vocabulary (mass leads, size follows,
momentum handed from gesture to spring, recoil only with gesture
energy, nothing appears from nothing: entrances start at 0.96 scale).
Desktop motion is tiered by cost: compositor paint loops first, layout
tweens last, 60Hz budget with idle scenes requesting no frames.

## Voice & Content Strategy

Copy is plain, specific, and calm. No AI slop text: never an em dash or
a double hyphen used as a dash in user-facing copy, no corporate filler
or buzzwords. Use a comma, a colon, a period, or a shorter sentence.
Buttons say the verb ("Save",
"Connect", "Delete “Project brief” forever?": confirmations name the
object and repeat the verb). Errors lead with what happened in plain
language and one fix; technical detail is one disclosure away. Empty
states are one quiet line plus at most one action. Status words,
problem wording, and turn footers are shared between platforms through
`packages/koko-client`, so the same event reads identically on desktop
and phone. Numbers and durations use tabular figures; times are
relative in lists, absolute in detail. A brief connection drop keeps
the current surface and its last lists through the reconnect grace:
settling shows nothing, reconnecting one quiet line in place, and only
an offline or final state replaces the surface with the problem.
Actions that need the machine still read the raw connection, so the
grace calms the display without promising a send will land.

## Components

Component tokens in the frontmatter cover the core set; behaviour notes
below are normative.

**Buttons.** Desktop: one `Button` with primary (accent tint, weight
600), secondary (ink fill), ghost (fills on hover), destructive.
Heights 24/28/32 by size; `focusVisible` shows a 2px accent ring for
keyboard focus only, offset 2px on the primary (and on a checked switch)
so the ring cannot merge into the accent fill it surrounds. A quieter
`AgentAction` style exists so cards with several agent actions still
keep one primary. Mobile: `prominent` (the one solid commit per
screen), `tinted` (accent-soft), `plain` (text),
`destructive` (red text; red fill only in confirmations). Large 48pt,
medium 36, small 32 with the touch target grown to 44.

**Fields.** Desktop fields have no edge at rest; hover draws a 1px ink
edge, focus a 1.5px accent edge with a 7% accent wash, invalid a red
edge plus halo. Mobile fields sit on `surface` with a hairline `line`
border, radius 14, minimum height 48. Placeholders are tertiary ink;
labels sit above the field on mobile, inline in inspector rows (76px
label column) on desktop.

**Chips and pickers.** Pill chips carry a glyph or project dot, a label,
and an optional chevron; selected state is the accent tint. The mobile
Notes project filter is a horizontally scrollable chip row (All, Global,
then projects with live notes, the active chip always kept) beside the
space chip; Tasks keep the menu capsule. Token chips
(mentions, attachments) are removable values at 24px. A sent message's
skill chip keeps its glyph, caps its label, and opens the skill definition
resolved through the thread's project skill index; a skill that is gone or
agent-provided stays inert, with the reason in its tooltip and accessible
name, which always name the skill whole. Keyboard hints
render as small `Kbd` chips, right-aligned in menus. A picker value an
agent definitively refused stops being offered: hidden from the picker,
or shown disabled with a plain "Not available for this agent" note while
it is the current value; uncertain failures never hide a value. Flyout
option groups carry an accessible name (the control's own label), and
picker edit motion (slider glide, label swaps, popup arrival) collapses
to instant or a short fade under Reduce Motion. A starred model favorite
remembers its effort (and speed tier where offered): the row shows the
stored combination quietly beside the name (`High · Fast`), selecting it
applies model and effort in one motion, and changing effort afterwards
never rewrites the favorite until it is re-starred, which the star's
tooltip names as an update rather than a removal. When no effort slider
applies, the picker keeps one compact status line in the track's place
instead of a dead control or silence, and it distinguishes the three
reasons: the connection provided no tier information (never worded as
unsupported), one fixed tier (named, with its tier indicator), and no
tiers to choose. The mobile effort row likewise stays and names the
reason rather than disappearing.

**Cards, lists, rows.** Desktop cards: radius 13, hairline edge, faint
fill; toned cards take a 7% tone fill with a 17% edge. Sidebar rows are
28px with radius 8; menu rows 26px. A thread row's status glyph is never
icon-only: the same status words show in its tooltip on hover or keyboard
focus and ride the row as its accessible description, while the row's
accessible name stays the thread title; a collapsed project's summary glyph
carries the same words. One quiet header control, Show
current thread, opens only the group holding the open thread, scrolls
only the sidebar to its row, and outlines it briefly; it is absent with
no current thread, while searching, or when the thread is outside the
sidebar scope, and it never changes selection, filters, or machine
scope. Mobile has one list anatomy
everywhere: inset groups (radius 14) of 44pt-minimum rows, hairline
starting at the title edge, section headers in sentence case with an
optional count and one trailing action. The one gallery exception is
mobile Pinned notes: `accentSoft` cards (radius 14) in two columns,
collapsing to one when a card would drop under roughly 150pt at the
reader's text size, row cards sharing the tallest height so footers
(project, age) align; tap, swipe, and long-press match the rows.

**Composer.** The composer is a card (desktop radius 19.2, mobile
radius 24 plate) with the editor, a tray above it for queued follow-ups
and attachments, and a footer of picker chips ending in a round Send
that becomes Stop while a turn runs. In a started desktop chat the
footer stands down while the draft fits on one line and nothing is held
above or under the editor, leaving a single row of attach, editor, the
queue toggle when work is waiting, and Send or Stop. A wrapped or
multi-line draft, attachments, quotes, a notice, an elevated permission
mode, or a plan or debug mode brings the footer back. A new chat and
the legacy shape keep the footer at all times. Every stop path (the control,
Escape, a menu, a slash command) enters one pending state in that same
control: disabled, labelled "Stopping…", repeats ignored, clearing on
run end, failure, reconnect, or a timeout; no second control or banner
announces it. An armed harness switch is one quiet row above the
composer naming the target and its Cancel; while the send that executes
it is in flight, that same row reads as switching with the handoff being
written and Cancel is gone, since the delay is the handoff and there is
nothing left to cancel. A pick on the same harness uses that row to name
only what changes ("Next message: Sonnet 5.5 → Opus 5.5"), by display
name and never an id. A Pal's own model is a setting, so it shows no
row. Sent user messages reuse the composer
surface. Disabled Send always has a stated reason. The queue
reads in send order (desktop rows top to bottom, mobile rows numbered);
reordering is one position per action, quiet at rest and revealed on
hover or keyboard focus on desktop (move actions, plus Alt+Arrow on the
focused row, with focus following the moved row), and a long-press menu
on mobile. A reorder slides the moved rows paint-only on the fast
smooth-out token and is instant under Reduce Motion. Merging folds a
follow-up into the one directly before it from the same revealed actions
(a short Merge label on desktop, Merge with previous in the mobile
menu), keeping the first row's place; when an attachment would change
paragraph, a confirmation names the body, images, and files in the order
they will send before anything merges. Queued row actions stay hidden at rest across single and multi-row queues,
matching Background tasks and Subagents so resting rows show metadata only.
On hover or keyboard focus, edit, merge, move, pause and remove reveal as
icon buttons beside a labelled Steer pill on the right while the running
turn can take a steer. A paused row, or a row on a turn that cannot steer,
omits Steer and keeps the same hover reveal for its remaining actions. When the latest turn stops, fails, or
hits a usage limit, the daemon pauses the queue: the tray summary reads
"N queued · paused", the Queued label becomes the pause reason with the
one Resume control (mobile: the capsule says paused and the queued sheet
carries the notice and Resume), and no extra banner repeats it. Resuming,
sending manually, or emptying the queue clears the pause. One follow-up
can also pause on its own, from the same revealed actions on desktop
(a quiet Pause/Resume beside Merge, no new glyph) and the long-press
menu on mobile: dispatch skips it, later follow-ups send in their
relative order, and the row stays in place with its detail beside
one Paused label, the detail giving way first when the row narrows.
The summary counts it ("3 queued · 1
paused", or "3 queued · paused" when nothing can dispatch) instead of
looking idle, and no banner repeats it. Resuming the whole queue never
unpauses a row paused on its own; editing, moving, or merging never
changes a row's pause, and rows whose pause states differ do not
merge. Editing an earlier message refuses while follow-ups are queued,
including ones queued from another device: the daemon names the queue,
the person handles it first, and no queued row is discarded or sent
into the rewound conversation ahead of the edited message.

**Pal chats take a message at any time.** While a Pal works, what you send
joins the running turn on its own and reads as an ordinary sent bubble:
no Steer control, no send mode, no waiting state. A row stays queued only
when it cannot join, and it says why in place of the "Queued" label:
"Vega reads this next" when the agent cannot take it, "Answer above and
Vega reads this" while a card is open (Vega stands for the Pal's name).
Edit and remove stay. Stop is still the only interrupt. Do not promise
"instant": the agent reads a joined message at its next step. Other
threads keep Queue and Steer, and so does a Pal chat on a daemon without
`pals.queue.join.v1`.

A Pal composer is a chat box: attach, text, send. It shows no model,
effort, permission, context, project, branch or delivery control, on
desktop or phone; the Pal's settings hold its model. While a Pal works,
the single action button stays Stop when the draft is empty and animates
into Send as soon as text or attachments are ready, while Escape on
desktop and the phone's add menu keep Stop reachable mid-draft. The
phone's Pal chat also drops the thread menu, the inspector and the
workspace entries of the add menu.

A Pal runs only on a model the person picked. Nothing preselects one and no
Pal screen offers a default. Until then its chat asks for a model and takes
no message: desktop picks in place, the phone opens the Pal's model setting.

**Transcript.** Assistant prose full width; user bubbles right-aligned
(max 80% desktop, 94% mobile). A user message past twelve rendered lines
clamps inside its bubble under a fade into the bubble fill, with a quiet
Show more / Show less in the bubble; the budget is measured from rendered
height, short messages are untouched, and the full text stays reachable
(copy, find, screen readers) without expanding first. A Markdown image
embedded in a paragraph sentence renders as the same image block as one
on its own line, in reading order between the prose around it, with no
extra caption or control; where splitting would break the surrounding
structure (a list, table, quote, heading, link or code example), the
native rendering stays instead of a broken structure. A subagent prompt
clamps tighter, at six lines, as "Show full prompt". Tool work folds into one muted summary
line ("Edited 2 files · ran 3 commands") that opens into a tree of tool
rows. In the edited-files card a long path keeps its file name whole: the
muted directory takes the ellipsis, widening restores the full relative
path, and hover plus the row's accessible label carry the complete path;
the generated, discarded, and diff-stat marks keep their space. While a reply streams, completed blocks keep their rich layout and
only the unfinished trailing line waits as plain prose in the same type,
with no badge or extra chrome naming it; it swaps in once when the line
completes, code inside an unclosed fence stays live, and a reply that stops
mid-block renders that block in its final form, never hidden. Request cards
(approvals, questions) stack over the composer and
are keyboard-answerable on desktop. A remembered-approval row (session or
always) appears only when approving can actually be remembered; a one-time
approval, such as a Plan turn's read, shows only Allow once and Decline, so
no control promises a grant the daemon will not honor. Typed question answers are kept
while the question waits; when a question expires, one quiet notice
above the composer offers the answers back as editable text (Restore
answers / Dismiss), never sent automatically and never duplicating
text already drafted. Density modes can hide successful
or all tool rows; approvals and errors always show. Rendered fences
(math, diagrams, SVG pictures) share one anatomy: a code header with a
Preview/Source switch, expand, and copy. Diagrams keep their natural size inline, centered and shrunk only
when wider than the column, so a narrow flowchart never stretches
its labels past body size. Pinch or use modifier-scroll to zoom,
double-click to toggle between fit and 200%, and drag to pan. Plain
scrolling moves the conversation. The header shows zoom and reset
buttons when space permits. Other pictures keep their own size until
they outgrow the column. A fence that cannot be drawn stays
source with a plain note, and a simplified picture names what was
removed. Agent artwork is drawn only from a whitelist; fixed-color
artwork keeps its colors on a light canvas in dark mode, while
theme-following artwork recolors with the theme. A diagram opened in a
tab is the expanded view: the picture sits on the shared zoom surface
(drag and two-finger scroll pan, pinch and modifier-scroll zoom about
the pointer, double click toggles fit/200%, plain and primary-modified
+/-/0 and arrows while the tab holds the keyboard, all instant under
Reduce Motion), with one grouped toolbar floating over it: the zoom
percentage, zoom out/in, then source, copy source, copy image (in the
theme it was rendered in) and full screen, short labels in tooltips
and accessible names. A diagram's percentage reads against fit (100%
is the whole diagram in view) over a 50–300% range, and the percentage
itself is the reset-to-fit control, so no separate Fit toggle repeats
it; while the picture overflows, dragging pans with a grab cursor
clamped to the overflow. The native viewer uses a higher-resolution image
for narrow diagrams and updates its transform once per gesture frame.
Full screen is opaque
and keeps its own zoom, so closing it returns to the tab view
unchanged. Decision
nodes read apart from steps by a soft blue tint and
edge as well as their diamond shape, in both themes; branch labels sit
on a canvas-coloured halo plate off their line; database nodes are
cards the same height as step nodes.

**Selection actions.** Selecting text in any settled message (the
assistant's or the user's own) raises one quiet floating bar at the
selection: Quote, Note, New chat, short labels with bound-chord hints.
It never takes focus, so native selection and copy keep working under
it; copying or collapsing the selection dismisses it. In a narrow pane
the hints drop first, then the labels (icon-only, accessible names
kept), before any action does. Right-clicking a settled message offers
the same actions plus Copy, which takes the selection as captured on
mouse-down or the whole message source; streaming replies and images
get no menu. A quote chip names whose message it came from, and its
comment editor shows visible Save and Send with their chords. A chat
started from a selection records its source and shows one quiet source
line with a way back. Escape in a comment editor closes it like Save,
keeping the comment on the chip. On mobile the long-press menu carries
Quote and New chat for the whole message, including a reply still
streaming; Quote holds the same citation chip above the composer, with
its comment editor, remove, and a tap back to the source message. Quote
part opens the message in a sheet that cannot be edited, where the
selection becomes the chip, or seeds a new chat; different parts of one
message are separate chips, the same part twice is one. Unsent
mobile chips and their comments persist on the device with the rest of
the draft state and restore into the same draft after a restart, without
stealing the keyboard on launch; sending, removing, or clearing the draft
deletes the persisted copy. A chip whose source thread is gone keeps its
readable face, comment, and send, with the source line naming the source
unavailable and no jump control pretending at one.
**Diffs.** Layout is a per-review choice: the display menu in a thread
offers Default (naming the current default), Unified, and Side by side,
and picking one remembers it for that thread only, on the thread itself
so it follows across machines. Settings › Appearance holds the default
for threads without their own choice; changing it never overwrites a
thread's choice. The menu stays quiet at rest behind the display-options
button; no badge announces a remembered layout. Palette and whitespace
are per-device reader choices on both platforms: mobile Settings ›
Appearance › Diffs offers the colorblind palette (blue additions,
vermillion removals, a solid edge bar for additions and a dashed one for
removals, so they differ by more than hue) and hiding whitespace-only
hunks, applied to every mobile diff as soon as they change. On desktop
the same display menu carries word-level changes: one checkbox, off by
default, that picks out the changed words inside a paired removed/added
line with a stronger tint and semibold (weight as well as hue) in both
layouts; a rewrite with little in common stays a plain row tint, and
toggling never resets per-file open state. The same menu carries rich
Markdown preview, on by default: a changed Markdown file opens as its
rendered document with a quiet Preview and Source switch on the file, and
Source keeps the patch and line comments.

**Recap.** A thread's recap is a generated summary that lives beside the
chat (a desktop tab, a mobile inspector pane), never inside the transcript
and never in place of it. The header carries the freshness: when it was
generated and through which turn, absolute in detail. When newer turns
exist past that point, a warning-toned "Stale" chip says so beside the
label; the old recap stays readable. Generation is explicit (one short
Generate / Regenerate action), runs quietly in the background, and never
blocks reading the recap or the chat; the generating state is a busy
button and one calm line, not a blocking surface. A failure leads with
plain language and one Retry, inline, and keeps the previous recap. The
body renders as a document at a readable measure and closes with a quiet
footnote naming it a summary of the transcript, so it never reads as
thread state. Short labels on controls; the detail (coverage, staleness,
the footnote) sits in the header and body, not on the button.

**Menus, sheets, dialogs, toasts.** Menus anchor to their trigger, open
in 250ms about the trigger corner, highlight nothing until pointer or
key moves, and return focus to the trigger on close. A menu or picker
stops at about twelve rows, half of the next row showing, and scrolls
(context menus may run taller); arrow keys keep the active row in view,
and a list with a current choice opens on that choice. The thread
filter stays short: Agent and Tag are each one row showing the current
choice, opening their list beside the menu. Dismissal follows
the input that dismissed: Escape, or Enter or Space choosing a menu
item, unmounts a menu, context menu or dialog at once with no exit;
a pointer dismissal (clicking an item, pressing outside, the close
button, a dialog's own buttons) plays the exit. The last input decides,
submenus follow their root, and a busy dialog that declines dismissal
(Escape, the close button, or an outside press, asked before any exit
starts) stays fully present, so a result landing right after the press
is still seen and heard. Desktop sheets dock to an edge with a 60% scrim;
mobile sheets are native form sheets on iOS and a custom equivalent on Android with identical anatomy.
Toasts stack bottom-right on desktop (max 3, 4s default, pause on
hover) and above the home indicator on mobile (swipe to dismiss); a
page-load failure is never a toast. A copy that would land on a folder
the user already has asks in the copy sheet's existing replace warning,
naming the folder rather than a version; it adds no second dialog or
control, is never preselected, and cancelling leaves the folder untouched.

**What's new and release history.** After an update the desktop shows one
quiet dialog per version, never on first install and never again after
dismissal, sharing the update-details anatomy (artwork, eyebrow with
version and date, scrolling notes, one primary Done) so the pre-update
announcement and the post-update dialog read as one story. Notes are
bundled at build time; the dialog never waits on the network and never
blocks startup work. Settings › About carries the full release history
offline: one row per version with its date, the running version marked,
notes on demand. Before an update, the announcement toast offers
Download, Remind me tomorrow, and Install and restart behind an
in-card confirmation; a package install shows its download and
install command instead of a dead Download. Download progress and
completion update that same card in place, never a second toast. Installing
first drains this machine's daemon: in-flight work gets a bounded wait, and
a deferred drain reports what is still running in that same card, with the
same Install control retrying once it finishes; no separate drain surface.
Remind me tomorrow silences that version for one day across
restarts and never a newer version; dismissing without choosing
hides the card for the session only, and Settings always shows
the pending update. A check that finds a release downloads and
verifies it in the background, so installing starts at once once
confirmed.

**Waiting that only the app holds.** A send queued in the outbox for an away machine reads
"Waiting for {machine}" and survives the app closing. A chat held in the app itself (its
attachments are too large to queue) reuses that one waiting line with its cost attached,
"Waiting for {machine} · keep Koko open to send its attachments", in the bubble, the background
note, and the disabled composer. No second control or badge: the difference is durability, so
the words carry it, and a held wait never reads as safely queued.

**Failed starts and read-only threads.** A new chat whose agent fails to start keeps its tab and
its prompt bubble, with a failure row naming it as label plus detail ("This chat could not
start", then what to do) and short Retry / Edit / Dismiss actions. Retry reuses the same chat;
text typed while the failure showed is never dropped or substituted for the first prompt: it
carries into the retried chat's composer, and a follow-up sent from that composer goes behind
the retried first prompt. Dismiss hides only the failure row; the prompt stays readable and
copyable. A thread that can no longer be continued (archived, moved, inbound, a subagent
record, or daemon-marked read-only) opens with the composer replaced or disabled and a plain
explanation, decided from the thread's durable state, never from a transient load failure.

**Problems.** Three registers: page (`ProblemState`), section
(`ProblemRow`), background (toast). Tone icon, plain headline, one
primary fix, technical detail behind "Show details" with Copy.

**Share card.** A message shared as an image renders as one clean card
at a fixed reading width, in the current theme's own colours made
opaque: prose, headings, lists, tables, code and quotes keep the
transcript's anatomy, diagrams and formulas appear as pictures, and
nothing of the thread around the message is included. The only chrome
is a quiet footer ("Koko", plus "n of m" when the message paginates).
Long messages paginate at block boundaries rather than shrinking or
cutting; the share surface states the page count before anything
leaves the app. Desktop shows the exact image in a dialog with one
primary action (Copy image) and Save beside it; mobile hands the
pages to the platform share sheet. A render failure degrades to a
plain sentence with Retry, never a broken or partial share.

**Thread export.** Exporting a thread is a quiet menu action, never a
resting toolbar button. The archive is built on the thread's own
machine; desktop states what is inside (entries, attachments included
or listed by name, size) in a dialog with one primary action (Save
ZIP) before any file is written, and mobile hands the ZIP to the
platform share sheet. Progress reads plainly ("Preparing export…");
a failure is a plain sentence with Retry, and a failed save never
leaves a partial file presented as complete.

**Event lines.** Something that happened to the thread, rather than
work the agent did, is a wavy line between turns with its label in the
middle: "∿∿ Sonnet 5.5 → Opus 5.5 ∿∿". A change shows before → after, the
old value quieter than the new: "Effort: Medium → High". The wave is the brand accent (lime in
dark at 36%, olive in light at 45%), 8px tall, a crest every 20px,
1.5px stroke, and each half starts at the label so the two mirror.
Rows keep one rhythm: 16px above and below a 22px label line. The
events are: new session (`/clear`), model or effort change, permission
mode change, branch change, agent updated, fork boundary, rewind
("Reverted 2 turns" or "Rewound 2 turns · files kept", placed before
the first turn it took out), context refresh, the agent's own
compaction, compaction while idle, background compaction, harness
switch, account switch or wait, scheduled run, child agents finished,
pull request merged or closed, a pause of three hours or more on one
day ("3 hours later"), system rows, and "Where you left off". The last
uses the stronger `mark` tone (80% dark, 70% light) and comes with a
"N new since you left" pill that jumps to it. Every compaction speaks
one vocabulary (`transcript/Compaction.tsx`): the shrink glyph in the
brand accent, its title, the sizes before → after ("312K → 38K", the
old size quieter) and a saving pill in the brand accent ("−88%"); a
card with room draws one bar on the model's context scale: the current
context in the brand accent, the rest of the size before in a quiet
fill, and the room left to the model's maximum as an empty outline,
with a one-line key ("46K now · 241K before · 759K left of 1M"). The agent's own
compaction is one row in a running turn's work, "Compacting context…"
under a shimmer that settles in place into its sizes, and becomes an
event line once the turn ends. A row with more to say opens into a ticket: its
waves become the top edge, the sides drop from the waves' ends, and an
outline card with square top corners and a 12px-radius foot hangs
below. The ticket has no fill, because a fill would cut through the
label. Hovering a label shows when it happened, and who did it when
that is known. Events arrive with the waves drawing out from the label
and never move after. Settings › Appearance › Transcript › Event lines
picks All, Important (only what changes the next turn) or None.
Context refreshes, idle compactions and account notices always show,
because they hold content or an action. The thread menu's Events
submenu lists every line shown and jumps to one. Exported Markdown
writes each event as `--- text ---`. Mobile draws the same wave
(`ui/WavyRule.tsx`) through `SystemRowLine`.

**Agent live views.** What an agent does on a screen shows as a picture
with one caption, never as a control panel. On the desktop a computer
or browser view floats in the corner of its chat while the agent works:
a black card, radius 16, the picture whole, the address or app and the
latest step over a scrim at the bottom, and its two controls only under
the pointer. It leaves 12 s after the turn. The browser also has a dock
panel (`agentBrowser/`): a 40px bar with the address, Stop while the
agent works and one button, then the page from the top on the pane's
own surface, then a line that says the step in hand or whose turn it
is. Page and line sit together as one group: the page keeps its own
shape, so spare height in a tall pane splits around the group instead
of pooling between page and line. While the agent works the page
takes no input and other tabs are
dimmed. **Take control** is secondary until the agent asks for the
user, then primary; **Hand back** is primary, because the agent waits
for it. The last step is a 14px blue dot with one ring on landing, and
no ring under Reduce Motion. A page's own question is a card over the
page. A password or code for a page is asked on the password card that
`sudo` uses, titled with the site it goes to; its amber line appears
only when the field belongs to another site or the connection is not
encrypted. In a group chat the corner view shows the browser of the Pal
that is answering, and **Answer {name}** opens the chat it waits in.
The phone shows the same as a line above the composer that opens a
screen: picture, one line, two buttons, with a text field and the keys
a phone lacks once the user drives. That group sits together the same
way, spare height split around it, never between picture and
buttons. On both apps the agents' browser is
a browser window wherever it is a destination: the dock panel, tool
rows, consent cards, settings, mentions, a Pal's switch. The globe stays
for the page itself and for web fetch, dev servers and time zones.

## Do's and Don'ts

Do:

- Use the accent tint for the one commit action and for selection;
  step everything else down.
- Give each action one visible control per surface. If a title or row
  already opens the item, make that link clear instead of adding an
  Open button. Keep separate controls for distinct outcomes, such as
  opening a pull request in the browser rather than in Koko.
- Separate resting surfaces with steps and hairlines; save shadows for
  floating layers.
- Keep nested radii concentric (inner = outer − padding).
- Animate fresh arrivals only; keep history still.
- Show focus rings for keyboard focus; keep pointer focus silent.
- Lead failures with plain language and one fix; disclose detail.
- Follow OS accessibility settings live (Reduce Motion, Reduce
  Transparency, Increase Contrast, Dynamic Type).
- Grow small visuals to full touch targets on mobile (44pt minimum).

Don't:

- Don't add a second primary action to a surface, or a solid red fill
  outside a confirmation.
- Don't put a shadow under a translucent glass fill.
- Don't hard-code colour, radius, or spacing literals where a token
  exists; don't invent tokens for one-off values.
- Don't animate layout when a paint-level change reads the same.
- Don't toast a page failure, and don't duplicate a failure as both a
  toast and an inline card.
- Don't make assistant prose into chat bubbles.
- Don't give one action two visible controls, or repeat the same
  information across label, badge, tooltip, and icon without a
  distinct purpose for each copy (see Design Judgment).
- Don't use tertiary text for information the reader must act on; it is
  for timestamps, counts, and disabled states.

## Desktop Conventions (GPUIX)

GPUIX renders natively (React on Bun over a GPUI fork). There is no DOM
and no CSS cascade: web design guidance applies only as ported values.
Theme variables are resolved to concrete colours at build time in
`apps/gpuix/src/theme.ts`; glass is a material system (rim, top
highlight, frost classes, readability floors), not a blur filter.

- **Shell.** 46px title bar, 52px app rail, 8px frame inset, one
  workspace card (radius 12, 0.6px edge) owning all clipping. Focus
  regions (sidebar, conversation, dock) show a 1px inset ring only
  during keyboard navigation. Resize handles have a 16px invisible hit
  area, a 2px line on hover/focus/drag, keyboard steps, and
  double-click reset.
- **Window material.** Three scopes (Solid / Sidebar only / whole
  window) with per-variant opacity floors; macOS vibrancy, Windows and
  Linux system variants. The Solid look stays byte-identical when glass
  is off.
- **Keyboard first.** `focusVisible` rings (2px, offset 0; offset 2px
  where the fill is the accent itself, a checked switch or a primary
  button) on every interactive control; menus highlight nothing until
  pointer or key moves; Escape closes the innermost overlay first;
  sheets and dialogs return focus to their opener. Shortcuts use
  platform primaries (⌘ on macOS, Ctrl elsewhere) with AltGr-safe
  chords off macOS. The one shipped exception is reasoning effort:
  Control+Shift+comma and Control+Shift+period step it down and up on
  every platform, leaving Settings and zoom free, listed and rebindable
  in Settings › Keyboard like the other commands; the pair acts only on
  the composer surface, never in a terminal, preview, or another text
  field, stops at the ends of the offered range, and yields to a binding
  the person made on the same chord. No second control announces it:
  the model chip's effort label is the feedback.
- **Density.** Whole-window UI zoom 80–200% scales text, icons,
  padding, and hit areas with reflow. Transcript density modes
  (all / hide-successful / hide-all / minimal) fold tool work;
  approvals, questions, and errors always show.
- **Icons.** Pickable icon sets in Settings › Appearance › Icons, saved
  per device and applied live. Six sets are predownloaded and work
  offline: Line (default), Anime, Kawaii, Kubai, Koko Duotone, and Clay.
  Every other catalogue style (35 packs) downloads on demand from the
  collapsed More icon packs list, so unchosen styles cost no bundle
  bytes; downloads are sanitized, hash-verified against a pinned
  manifest, installed atomically under a storage quota, and deletable,
  with progress and size on the row. Every glyph is a meaning in
  `icons/meanings.ts`; one meaning owns one shape per set, and a meaning
  a set cannot draw falls back to Anime, then Koko Duotone.
  Colour artwork keeps its own colours. Single-colour packs use the
  native SVG mask to smooth thin strokes at the target size.
  Koko Duotone combines a bold stroke with a soft fill. Contrast-critical
  glyphs on filled discs, inline text chips, loaders, and identity marks
  (provider, project, space, file-type, OS and forge marks) stay monochrome
  in every set. Control glyphs 14–16px, chevrons 12px, badge
  glyphs 12px at 80% opacity. Provider marks keep their brand colours;
  the twin-K logo keeps its own. No single icon looks the
  same: one action owns one glyph shape and one distinct transform-only
  micro-motion pose on hover/focus/active (rest still, nothing loops
  except loaders, Reduce Motion rests). Distinct actions get distinct
  shapes, not just distinct motion, tint, or pose on a shared glyph; the
  same action keeps its shape and pose on every surface. Reassigned
  shapes live in `motion/actionGlyphs.ts`, poses in
  `motion/iconMotion.ts`, and `motion/glyphAudit.test.ts` inventories
  every icon-bearing control and fails on a shape shared by two distinct
  actions. Resting marks count too: thread status states each own a
  silhouette (hourglass, octagon, radar, envelope), never a dot told
  apart by colour, and near-identical families (trash/delete, eye/view,
  chevron/arrow) are split by shape, not by name. Motion is paintTransform only, so a lit icon costs
  no layout, render, or SVG repaint per frame.
- **Accessibility.** Reduce Motion, Reduce Transparency, and Increase
  Contrast are polled live from the OS and change tokens, not layout
  branches: contrast forces Solid scope, real card borders, and
  stronger problem edges. Chrome text is non-selectable; document
  bodies opt into selection.
- **File editor.** Save state reads at a glance and stays quiet, in
  the one slot that already carries it: the tab's close slot holds
  the unsaved dot, the busy ring while a save or an explicit reload is
  in flight (closing waits), and a brief check once a save lands
  (the slot stays clickable) before it clears — no extra badge, no
  success toast, no "Saved" banner. The file header still says
  "Unsaved" or "Saving…" in tertiary text; the silent 2 s disk
  check never spins the tab. Optional autosave
  (off by default, per device) writes after typing pauses for the
  chosen delay; it never overwrites a file that changed on disk
  (the conflict bar's Overwrite / Reload decides first; Reload
  confirms discarding the draft), and a failed autosave is one
  problem toast per failure episode with a Retry, never a stack
  of repeats. Leaving the file view flushes a pending autosave
  first and blocks on a failed or conflicted draft until it is
  saved or explicitly discarded; closing the window asks about
  unsaved files in one dialog whose primary button names what it
  will do (Save, Overwrite for a file that changed on disk, or
  both), and a deleted file offers no save there. A refused save
  and an external change for the same file are one notice naming
  the file, never two stacked.
- **Task strip.** While a turn runs, the agent's own checklist sits
  directly above the composer, in the request stack's surface under the
  activity tray: one 36px line with a progress ring, the step in hand
  and a done count. It opens on request to every step (task status
  glyphs, finished steps dimmed, long steps wrapped, seven and a half
  rows before it scrolls, the current step kept in view). It shows only
  a plan of two or more steps that this turn has touched, gives way to
  a waiting request, and leaves with the turn; the thread details'
  Tasks section keeps the plan.
- **Pinned messages.** Pinning is a quiet toggle in the message footer
  (outline pin at rest beside Copy and Save to note, filled pin in the
  accent tint when pinned; a pinned prompt keeps one small filled pin
  where its hover footer will appear, so the state reads without
  hovering and the transcript stays quiet). Pins collect in the
  environment panel beside Notes — a collapsible "Pinned · N" section
  that exists only while pins do — in transcript order, each row a
  two-line preview with role and time, click landing on the exact
  message a third of the way down the viewport, trailing unpin. A pin
  whose turn was rewound away stays listed, muted and marked
  "Reverted", and still jumps to the message as it reads now; pins are
  never silently dropped. Copy always says "Pin message" / "Unpin
  message" so it never collides with pinning a thread or a note.
- **Thread goal.** A thread's persistent goal shows as one quiet capsule
  above the composer carrying the goal text itself (truncated, muted with
  a "Paused" prefix while paused), and only while a goal exists: no
  empty-state chrome. Clicking the capsule opens the one editor (text,
  per-turn token estimate, Pause or Resume, Clear, Save); with no goal,
  "Set goal…" in the thread actions menu is the entry point. The goal
  never appears as a transcript row. Beside it, an unfinished plan keeps a
  "Plan done/total" capsule while its strip is gone (the turn ended, or a
  request holds the stack), opening thread details and its Tasks section;
  a finished plan leaves the row. Running tasks and the queue keep their
  composer footer toggle and get no capsule, so each state has one
  control. The capsule row sits in flow above the composer, never over
  the transcript's last row.
- **OS badge.** The app icon's badge count is the attention model's
  total (waiting, failed, finished unseen), capped at 99+, clearing as
  threads are viewed or dismissed. It spans spaces and machines, like
  the rail's dots; view filters never shrink it. A platform that
  cannot show a count shows nothing rather than a stale number, and
  Settings › Notifications turns it off per device.
- **Window title status.** Off by default, one switch in Settings ›
  Notifications next to Spoken status. While on, the window title prefixes
  the open thread's status (Working, Needs approval, Needs your input),
  then the thread and project, ahead of "<machine> · Koko", and clears when
  the turn ends. The row's description says the title shows in taskbars and
  screen shares, because naming a thread there is the user's call.
- **Generated source-control text.** Commit messages and pull request
  text are generated in the writing style chosen in Settings › General
  › Source control: repository conventions by default (inferred from
  that project's own recent subjects and titles, never another's),
  Conventional Commits, or custom instructions. The choice is one quiet
  select with a plain-language hint; custom instructions autosave,
  survive style switches, and reset returns to repository conventions
  without deleting them. Style steers wording only, the required
  format always applies, and text typed by hand is never rewritten.
- **Fork boundary.** A forked thread marks where it branched with the
  session line's anatomy: a hairline divider naming the source thread,
  with an Open action back to it. Copied history above the line must
  never read as the fork's own work, so the boundary is always visible
  and never folds away. "Fork from here" lives in the settled turn's
  footer actions (icon only, full label in tooltip and accessible
  name); the environment choice (new worktree vs same folder) is a
  radio-tile dialog whose same-folder tile carries the collision
  warning. Whole-thread fork sits in the thread actions menu.
- **Notes tabs.** The Notes title bar uses the shared tab strip: one
  pinned Notes gallery tab with the feather glyph, followed by open note
  tabs with each note's project dot (hollow ring for Global). Actions
  stay contextual on the right (search, Display and New note on the
  gallery; Pin, Share and More on a note), and the strip's trailing `+`
  shows only while a note tab is active so New note never appears twice.
  Note tabs open permanently (no italic preview slot), keep `dirty` dots
  for save errors or conflicts only so autosave never flickers the close
  slot, and switch without entrance animation. Right-click offers Close
  tab, Close others, Close tabs to the right, and Close all; `Esc` blurs
  the editor and stays on the tab, while `⌘1`, `⌘2–⌘9`, `⌃Tab`, `⌘W`,
  and `⌘⇧T` match thread tabs.
- **Keep awake.** The opt-in hold (Settings › Background, off by
  default) is one quiet switch row whose description carries the
  battery cost and, when there is one to report, the current state
  ("Holding it awake now." / "Not available on this computer."). No
  badge, toast, or rail indicator: colour and chrome stay reserved
  for work that needs the user, and a machine that cannot hold says
  so in the row instead of pretending.

## Mobile Conventions (Expo)

The mobile app is Expo / React Native with expo-router. Platform-native
controls win where they are better; themed equivalents keep identical
anatomy where stock controls would break the language.

- **Navigation.** One stack. On the phone, the top-level section screens
  carry a bottom bar: Home and Search fixed, the reader's first two enabled
  sections beside Home, and the rest in Menu with Settings.
  Settings › Bottom bar reorders and hides the customizable sections;
  the choice is kept on the phone, sections added later append at the
  end, and hiding every section still leaves Home, Search and Menu.
  Large titles on library-style screens; detail screens push; forms and
  pickers present as sheets (native form sheets with grabber on iOS,
  custom sheets with the same anatomy on Android). Where a 224pt list and
  a 360pt conversation fit the safe area, a split shell adds a persistent
  sidebar instead of the bar; at 700pt and above it also offers an
  optional inspector column.
- **Lists.** One row anatomy everywhere (see Components). Swipe
  actions are 74pt per action with a full-swipe commit; long-press
  opens native context menus on iOS and themed menus on Android.
  On Android a swipe needs 16pt of sideways travel before it claims
  the gesture (about twice the scroll touch slop), so a vertical
  scroll with slight sideways drift stays with the list; other
  platforms keep the 10pt default.
  Section headers are sentence case with an optional count and one
  trailing action.
- **Touch.** 44pt minimum targets everywhere; small visuals grow their
  hit area instead of shrinking the target. Press feedback is a 0.96
  scale or a highlight fill, under 150ms. Haptics pair with a visual
  change in the same frame and are never the only feedback.
- **Icons.** One meaning name space, icon packs picked in
  Settings › Appearance. Six sets are predownloaded and work offline:
  Line (the default), Anime (cel colour with ink outlines), Kawaii
  (pastel with tiny faces), Kubai (layered blue), Native (SF Symbols on iOS,
  Material Symbols on Android, filled semibold silhouettes in
  monochrome token tints), and Clay (soft
  faux-3D). Their artwork ships in the app (`ui/iconArtwork/`, one
  module per set, loaded only when chosen). Every other style from the
  same catalogues is a downloadable pack, so unchosen styles cost no
  bundle bytes: the picker shows its size and progress, downloads only
  the glyphs the registry names from the pinned upstream package,
  sanitizes and checksum-verifies them, and installs atomically, so a
  failed or corrupt download keeps the current set. Installed packs
  can be deleted; downloaded packs share a 32 MB local quota; only the
  active pack is parsed into memory. A picker row never repeats an
  "Installed" label: the footer states once that the six predownloaded
  sets ship offline, a downloaded pack's size rides in its subtitle, and
  the checkmark and delete control own the row's right edge alone, so
  text and controls never compete or overlap. A meaning a set cannot
  draw falls back to Anime, then to Native, and an
  unreadable stored choice falls back to Line. Multicolour artwork is not
  recoloured by the caller's tint: muted and secondary tints dim it so
  selected and primary glyphs still lead; outline sets follow the tint
  like Native. Status meaning rides on contour (error octagon, warning triangle,
  pending dashed circle, denied ban sign), never colour alone.
  Contrast-critical glyphs (inverse or white on a filled disc, swipe
  action, or camera chrome) and identity marks (the twin-K brand,
  provider marks, space logos) keep their monochrome drawing in every
  set. One glyph, one meaning, on every surface: distinct actions,
  destinations, and states get distinct glyph shapes in each set, never
  the same shape told apart by tint, motion, or the label beside it; the
  same action keeps the same glyph everywhere, and the same verb on a
  different object (Copy path, Copy code) is the same action.
  `ui/iconMeanings.ts` registers the one meaning per glyph,
  `ui/iconGlyphs.ts` the glyph per catalogue, `ui/iconPacks.ts` the pack
  manifest, and tests pin coverage and uniqueness in every set, so a
  new meaning needs a new shape. Material names are unique per icon name, so a state pair (pin / pin.fill, star
  / star.fill) reads as two shapes on Android too. Icon buttons answer
  the finger at the glyph: turning glyphs turn, directional glyphs lean
  where they point, the rest rely on the target scale alone; a glyph or
  set swap settles in once. No icon loops (loaders excepted), and Reduce
  Motion stills all of it.
- **Accessibility.** Dynamic Type honoured with per-role ceilings plus
  the in-app text-size multiplier; every pressable carries a label and
  state; lists compose full-sentence labels; toasts and problem
  surfaces announce politely; agent turn status speaks through the
  platform announcement, background threads named, with a per-device
  off switch in Appearance settings; dialogs trap accessibility focus and
  dismiss on escape. Reduce Motion and Reduce Transparency are
  honoured globally.

## Shared and Diverged

Shared through `packages/koko-client`: status and problem wording,
transcript projection, project hues, composer token rules, and the
visual theme contract, so behaviour and language match across
platforms. Brand seeds (carbon, bone, lime) and the twin-K mark are
the same values on both platforms.

- **Attention is a triage queue, not an archive.** One shared model
  decides which threads claim attention (blocked, failed,
  finished-unseen) for the bell, the rail dots, attention cycling,
  and Older grouping. A failed thread's claim expires four
  hours after its last activity, quietly and live in open lists: no
  badge, banner, or animation marks the moment, and the thread's
  failed state stays visible in the thread itself. Blocked and
  finished-unseen claims never expire by age. Expiry never touches the
  thread, its failure record, or its history. Toggling the open thread
  between read and unread is an assignable command in Settings ›
  Keyboard, unassigned by default beside the other thread commands; it
  flips the same marker under the menu action's permissions and never
  clears another device's mark. Settling or reopening the open thread
  is the same kind of assignable command, unassigned by default; it
  runs the row and palette action, so a running or waiting thread
  cannot settle and the chord is not consumed. A manual "mark unread" is
  the daemon's, scoped to the device that made it and reflected on every
  client of the thread's machine; it is hidden while a thread waits or
  errored, and only a read receipt carrying that mark's token clears it,
  so another device's viewing never clears it. Archiving a thread, or its
  session ending with a request still waiting, releases that waiting claim
  at once on every watcher; a late event for an archived thread resurrects
  neither the row nor a claim, while a finished-unseen claim it already
  had stays until the thread is read. When waiting or unread
  threads sit below the sidebar's fold, one small pill floats over the
  list naming the count (waiting before unread, one mark per thread)
  and scrolls to the first; it tracks rows entering and leaving live
  and, once none remain below, it shrinks into the unread mark of the
  thread it named (fading in place when that row is not in view).
  A personal mention in a group
  thread is addressed to the reader, so it outranks every fold: its row
  carries a quiet `@` hint (counted past one) beside the title, the group
  leads the triage lists newest mention first, and settled, snoozed, and
  older groupings never bury it. The hint is passive, never a second
  control; jumping to or dismissing the mention lives in the row menu and
  the bell/Activity list, and only viewing or dismissing settles it.

Deliberately diverged (recorded, not drift): mobile radii and control
heights are larger for touch (48/36/32 vs desktop 24/28/32); mobile's
commit button is a solid fill where desktop uses a tint. Both platforms
default to Line and keep the saved `current` ID for Koko Duotone on
desktop and Native on mobile. Mobile type is the platform
reading scale where desktop is a dense 14px UI scale; desktop glass
has no mobile equivalent beyond iOS chrome blur. The shared DNA is the
carbon/bone neutrals, the ease curves (`cubic-bezier(0.23, 1, 0.32, 1)`
on both), the concentric radius rule, and one primary per surface.

## Observed vs Proposed

Everything above this section is observed in the shipping apps and is
normative. The items below are proposals and open questions, recorded
from evidence of inconsistency. They are non-normative: none of them
changes a token or a rule until it is adopted through its own issue and
pull request.

Proposed improvements (evidence-based):

1. **Keep the two light-mode accents distinct in code.** Desktop chrome
   uses olive and controls use blue. Both use lime in dark mode.
2. **Adopt the token scales that already exist.** Desktop spacing and
   radius scales are defined but lightly used (hundreds of literal
   radii, including fractional ported values). A migration to the
   tokens, with the genuinely distinct radii (picker 10.4, composer
   19.2) promoted into the scale, would make this document enforceable
   by lint rather than by review.
3. **Share visual tokens, not just words.** Brand hexes and space
   swatches are duplicated as literals on mobile (one light-mode green
   has already drifted: `#008A38` mobile vs `#00a240` desktop). A
   shared token export from `packages/koko-client` would close the
   drift class.
4. **Verify tertiary text contrast.** Tertiary text (~33–40% ink on
   desktop, `muted` on mobile) is used at 11–13px for timestamps and
   counts with no computed contrast check in source. Measuring the
   weakest pairs against WCAG AA and adjusting the floor if needed is
   a contained, evidence-based fix.
5. **Bring mobile up to desktop's contrast support.** Desktop reacts
   to Increase Contrast; mobile has no contrast-mode handling. Mobile
   also lacks an elevation token (shadows are per-surface literals)
   and its menu chrome literal differs from its `chrome` token.
6. **Retire legacy geometry.** A legacy select/combobox geometry and a
   second switch implementation survive on desktop; deprecated row
   components remain exported on mobile. Converging on the kit
   components removes a class of visual drift.
7. **Guard switch motion.** The desktop switch thumb animation is not
   Reduce-Motion-guarded, unlike the rest of the system.

Open questions (need an owner decision, not a guess):

- Should the desktop chat font-size setting drive the transcript type
  scale? The scale function exists but is always called at its 14px
  default in GPUIX; UI zoom is the only working size control.
- Mobile bundles Geist fonts but renders the system font. Adopt Geist
  for brand consistency, or remove the bundled files?
- Is one shared DESIGN.md (this file) the right shape as the apps
  grow, or should per-platform documents split out later?

## Design Judgment

Design quality is mandatory, not a polish pass after implementation.
Before a user-facing change, read this document, inspect the existing
patterns and controls on the surface, name the user's goal there, and
choose the smallest clearest interaction that serves it. A proposed
interface is a starting point to judge, never something to implement
blindly.

- **Redundancy-aware: one action, one visible control.** If a title or
  row is already clickable, it does not also get an Open button. The
  same information is not repeated across a label, badge, tooltip, and
  icon unless each copy serves a distinct purpose. Explanatory text
  never compensates for an unclear design; fix the design instead.
  Prefer improving an existing control over adding a new one, and
  removal over addition. Distinct actions stay visibly separate.
  Intentional redundancy is allowed only when it is demonstrably
  better for the user, and the pull request says why.
- **Every element earns its place.** Hierarchy first: the primary
  action is understandable at a glance, secondary actions stay quiet.
  Avoid unnecessary containers, cards, borders, icons, pills, and
  accents. Account for loading, empty, error, disabled, and completed
  states, narrow widths, long content, and both themes. Reuse tokens
  and existing primitives before inventing new ones. Preserve
  keyboard access, accessibility labels, discoverability, and safety
  affordances; compactness never trades them away silently.
- **Autonomy inside the surface.** Small, reversible, in-surface
  improvements that follow this document do not need separate
  approval. When a proposal is redundant, ship the better alternative
  and explain the choice in the pull request instead of implementing
  the redundant version. No unrelated redesigns, no removing
  meaningful function, no silent workflow changes; consequential or
  ambiguous calls escalate to the owner.
- **Final rendered review.** When rendering is possible, review the
  actual result before calling a change ready: is anything removable,
  are there duplicate controls, is the primary action obvious, is it
  consistent with neighbouring surfaces, and does it still read clean
  when repeated at scale? Fix what the review finds within scope and
  re-verify the remaining interactions. A reusable principle learned
  this way is recorded in this document.
- **Design Decisions in UI pull requests.** Every UI pull request
  body carries a short `Design Decisions` section: what was chosen,
  what was deliberately not added or was removed, any intentional
  redundancy and its justification, and honest visual verification
  (what was rendered and checked, and what was not). This sits
  alongside the `Design confidence` line below.

The goal is maximum usability with the minimum unnecessary interface.

## UI Workflow

How design work happens in this repository. This section governs
process; the token and pattern sections above govern the result.

- **Start from this document.** A UI change names the tokens and
  patterns it uses. New tokens are added here first (or in the same
  pull request), never invented inline in a component.
- **Apply design skills proportionally.** Small fixes (a spacing or
  colour correction) need a token check and a screenshot. New surfaces
  or pattern changes get a full critique pass against this document
  before implementation: hierarchy, states (default, hover, pressed,
  focused, disabled, selected), both themes, and the platform
  conventions above.
- **Look at rendered output.** UI pull requests include screenshots
  from the actual app (desktop: the repository's screenshot harness
  under `pr-screenshots-<issue>/` with commit-pinned links; mobile:
  device or simulator captures where available, otherwise the closest
  rendered evidence plus an honest note of what was not captured).
  Source-only review is not sufficient for a visual claim.
- **Critique and refine before ready.** Compare the rendered result
  against this document, fix drift (off-token values, second primaries,
  missing states, motion that ignores Reduce Motion), and re-capture.
- **Report design confidence separately.** Every UI pull request body
  carries a `Design confidence` line (High / Medium / Low, with a
  one-line basis such as "matches tokens, both themes captured" or
  "mobile captured on one platform only"), independent from the
  engineering Risk / Checks / Confidence lines. Low design confidence
  is a reason to keep a pull request in draft, not a footnote.
- **Escalate, don't guess.** Design decisions this document does not
  answer (new patterns, accent changes, density changes) go to the
  owner through the existing `needs-owner` path rather than being
  settled inside an implementation pull request. No unsolicited
  redesigns: proposals land in "Observed vs Proposed" first.
- **Maintain this document.** A pull request that changes a token,
  a pattern, or a convention updates DESIGN.md in the same change.
  When observed behaviour and this document disagree, the fix is to
  correct whichever is wrong and say so in the pull request.

Existing engineering rules are unchanged: verification tiers and
receipts from `AGENTS.md`, pull request metadata, screenshot evidence
conventions, and owner review before merge all still apply.

## Maintenance

This document was reverse-engineered from the shipping apps at
`main` `6722e7b` (2026-12-11). Token values were read from
`apps/gpuix/src/theme.ts`, `apps/gpuix/src/kit/controls.ts`,
`apps/gpuix/src/motion/tokens.ts`, `apps/mobile/src/ui/theme.tsx`,
`apps/mobile/src/components/liquid/motion.ts`, and
`packages/koko-client/src/brand.ts`; desktop derived colours were
computed from the theme derivation formulas at the default pack.
Rendered verification (both themes, glass scopes, zoom steps, device
captures) remains the standard for future updates: when a value here
and a screenshot disagree, trust the screenshot and fix the document.
