// Share a message as an image (#341): the message's Markdown is laid out offscreen as a
// designed card and emitted as SVG pages, which each client rasterizes (desktop through a
// hidden web view's canvas, mobile through react-native-svg). The layout reuses the
// transcript's own pieces where they exist — `splitMath` for display formulas, `splitTables`
// for table geometry, `codeTokens` for code color — and the platform's diagram/formula
// renderers supply their SVG through `ShareAssets`, so the picture cannot drift from what
// the transcript drew. Nothing here touches the network or the DOM: callers resolve assets
// first (`shareCardNeeds`), then build.
//
// Text is measured with real font advances (Inter/Geist, the wider of the two per glyph)
// plus a safety factor, because the rasterizer's system font is close to but never exactly
// the measured face: lines wrap a little early rather than overflowing the card.
//
// Long messages paginate at block boundaries (splitting paragraphs, code and tables when a
// block alone outgrows a page); the page count is stated in each client's share UI and in
// the card footer. Nothing is truncated silently.

import { codeTokens } from "./codeTokens.ts";
import { splitMath } from "./mathText.ts";
import { isSvgLanguage, renderSvgFence } from "./svgFence.ts";
import { splitTables, type ParsedTable } from "./tableCopy.ts";

export interface SharePalette {
  dark: boolean;
  background: string;
  /** Card/code surface that lifts off the background. */
  surface: string;
  text: string;
  muted: string;
  faint: string;
  accent: string;
  border: string;
  codeText: string;
  syntax: { keyword: string; string: string; comment: string; number: string };
  /** CSS font stacks; mobile leaves the UI stack unset for the platform default. */
  fontFamily?: string;
  monoFamily?: string;
}

/** A rendered diagram or formula at its natural size: SVG text where the rasterizer honors
 *  SVG styles (desktop), or a PNG data URI where it does not (mobile's SVG renderer drops
 *  `<style>`, which diagram output depends on, so mobile captures through its web view). */
export interface ShareFigure {
  svg?: string;
  dataUri?: string;
  width: number;
  height: number;
}

export interface ShareImageAsset {
  dataUri: string;
  width: number;
  height: number;
}

export interface ShareAssets {
  /** Mermaid source -> rendered figure, or null when it cannot be drawn (the card shows source). */
  diagrams?: Map<string, ShareFigure | null>;
  /** TeX -> typeset figure, or null (the card shows the TeX). */
  formulas?: Map<string, ShareFigure | null>;
  /** Markdown image target as written -> resolved bytes, or null (the card shows a placeholder). */
  images?: Map<string, ShareImageAsset | null>;
}

export interface ShareCardOptions {
  /** Card width in CSS pixels (the rasterizer scales). */
  width?: number;
  /** Tallest a page may grow before the next block starts a new page. */
  maxPageHeight?: number;
  /** The message is the user's own words: no Markdown parsing, line breaks kept. */
  plain?: boolean;
}

export interface SharePage {
  svg: string;
  width: number;
  height: number;
}

export interface ShareCard {
  pages: SharePage[];
  /** True when the message needed more than one page (the UI states the rule then). */
  paginated: boolean;
}

const DEFAULT_WIDTH = 720;
const DEFAULT_MAX_PAGE_HEIGHT = 3600;
const PADDING = 30;
const FOOTER_HEIGHT = 44;
const BODY_SIZE = 15.5;
const BODY_LINE = 23.5;
const CODE_SIZE = 13;
const CODE_LINE = 19;
const MONO_ADVANCE = 0.602;

// --- Text measurement -------------------------------------------------------

// Advance widths in thousandths of an em, the wider of Inter Variable and Geist Variable per
// glyph (extracted from the bundled faces), keyed by range start. Zero means "not in either
// face" and falls through to the class defaults below.
const WIDTHS: Record<number, number[]> = {"32": [281, 288, 466, 633, 642, 982, 644, 300, 365, 365, 501, 662, 288, 460, 288, 480, 663, 407, 619, 618, 646, 626, 620, 566, 619, 620, 297, 302, 662, 662, 662, 559, 966, 690, 680, 730, 722, 603, 590, 746, 743, 270, 597, 672, 580, 903, 753, 765, 650, 765, 672, 642, 646, 744, 690, 985, 682, 679, 629, 365, 455, 365, 471, 557, 323, 562, 612, 571, 612, 583, 395, 613, 591, 244, 260, 590, 267, 877, 591, 600, 612, 612, 379, 528, 392, 591, 562, 819, 585, 562, 552, 426, 333, 426, 662, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 281, 288, 571, 611, 725, 576, 270, 568, 591, 914, 454, 583, 662, 0, 666, 478, 456, 662, 442, 446, 323, 586, 603, 288, 317, 304, 482, 583, 802, 847, 882, 559, 690, 690, 690, 690, 690, 690, 994, 730, 603, 603, 603, 603, 270, 270, 270, 270, 735, 753, 765, 765, 765, 765, 765, 662, 765, 744, 744, 744, 744, 679, 636, 616, 562, 562, 562, 562, 562, 562, 919, 571, 583, 583, 583, 583, 244, 244, 244, 244, 583, 591, 600, 600, 600, 600, 600, 662, 600, 591, 591, 591, 591, 562, 612, 562], "256": [690, 562, 690, 562, 690, 562, 730, 571, 730, 571, 730, 571, 730, 571, 722, 710, 735, 612, 603, 583, 601, 583, 603, 583, 603, 583, 603, 583, 746, 613, 746, 613, 746, 613, 746, 613, 743, 591, 776, 591, 270, 244, 270, 244, 269, 242, 270, 244, 270, 244, 847, 494, 597, 260, 672, 590, 525, 580, 267, 580, 267, 580, 340, 562, 359, 595, 267, 753, 591, 753, 591, 753, 591, 0, 753, 591, 765, 600, 765, 600, 765, 600, 1088, 1000, 672, 379, 672, 379, 672, 379, 642, 528, 642, 528, 642, 528, 642, 528, 646, 392, 646, 399, 646, 392, 744, 591, 744, 591, 744, 591, 744, 591, 744, 591, 744, 591, 985, 819, 679, 562, 679, 629, 552, 629, 552, 629, 552, 314], "384": [612, 791, 656, 612, 787, 693, 730, 730, 579, 735, 858, 634, 612, 543, 601, 746, 618, 590, 511, 746, 636, 952, 275, 337, 678, 549, 242, 642, 908, 753, 591, 765, 762, 597, 871, 638, 775, 612, 726, 642, 528, 631, 547, 327, 648, 323, 646, 741, 620, 765, 634, 713, 679, 629, 552, 685, 685, 620, 542, 610, 609, 544, 543, 634, 267, 358, 242, 288, 0, 1274, 1165, 1136, 808, 484, 1324, 996, 833, 690, 562, 269, 242, 765, 600, 744, 591, 744, 591, 744, 591, 744, 591, 744, 591, 583, 690, 562, 690, 562, 994, 917, 746, 672, 746, 613, 672, 590, 765, 600, 765, 600, 685, 620, 242, 1351, 1274, 1165, 746, 613, 1118, 636, 753, 591, 690, 562, 994, 917, 765, 600, 690, 562, 690, 562, 601, 583, 601, 583, 269, 242, 269, 242, 765, 600, 765, 600, 644, 376, 644, 376, 744, 591, 744, 591, 642, 528, 646, 392, 634, 543, 743, 591, 632, 769, 632, 632, 629, 552, 690, 562, 601, 583, 765, 600, 765, 600, 765, 600, 765, 600, 679, 562, 398, 747, 408, 260, 905, 905, 690, 730, 571, 579, 646, 528, 552, 543, 543, 654, 741, 726, 601, 583, 605, 242, 765, 612, 647, 376, 668, 562], "8192": [546, 1091, 500, 1000, 334, 250, 166, 648, 288, 182, 91, 0, 0, 0, 0, 0, 358, 358, 648, 591, 1000, 1000, 479, 453, 261, 261, 241, 261, 440, 440, 421, 440, 584, 584, 562, 562, 288, 576, 864, 288, 600, 600, 0, 0, 0, 0, 0, 182, 1335, 1689, 223, 442, 662, 223, 442, 662, 455, 384, 384, 640, 575, 507, 540, 817, 817, 452, 723, 562, 192, 365, 365, 1022, 799, 799, 444, 603, 592, 592, 501, 302, 812, 540, 739, 726, 817, 549, 0, 882, 0, 0, 0, 0, 0, 0, 0, 281, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "8304": [459, 198, 0, 0, 460, 440, 444, 406, 450, 444, 429, 429, 429, 269, 269, 435, 459, 304, 442, 446, 460, 440, 444, 406, 450, 444, 429, 429, 429, 269, 269, 0, 401, 417, 427, 401, 451, 435, 396, 198, 624, 435, 437, 390, 245, 0, 0, 0], "8352": [729, 730, 729, 604, 611, 859, 770, 966, 1121, 954, 817, 612, 727, 710, 646, 1391, 0, 680, 746, 690, 665, 730, 0, 0, 646, 680, 594, 0, 727, 714, 726, 654], "8448": [966, 948, 0, 1175, 0, 972, 1003, 0, 0, 1046, 0, 0, 0, 0, 0, 0, 0, 0, 0, 444, 0, 0, 1154, 914, 0, 0, 0, 0, 0, 0, 691, 640, 601, 697, 894, 0, 0, 0, 770, 0, 0, 0, 672, 690, 0, 0, 632, 0, 0, 0, 590, 0, 0, 0, 0, 0, 0, 0, 0, 737, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 883, 0, 0], "8592": [954, 834, 954, 834, 1341, 834, 775, 775, 775, 775, 0, 0, 0, 651, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1144, 1144, 0, 0, 0, 0, 0, 987, 987, 0, 987, 834, 987, 0, 0, 0, 0, 954, 954, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 954, 0, 954, 0, 1341, 0, 0, 0, 0, 0, 0, 0, 0, 0, 608, 608, 0, 0, 0, 0, 1015, 1015, 0, 1031, 0, 0, 1031, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "8704": [0, 0, 634, 0, 0, 685, 681, 0, 0, 0, 0, 0, 0, 0, 0, 723, 0, 634, 662, 0, 0, 0, 0, 0, 0, 0, 660, 0, 0, 0, 936, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 378, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 297, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 662, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 662, 0, 0, 0, 662, 662, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1390, 1390, 1390, 1390, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "9472": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "9728": [1068, 0, 0, 0, 0, 1045, 1045, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 828, 828, 0, 1068, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1022, 0, 0, 0, 1022, 0, 0, 0, 0, 779, 993, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1025, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "9984": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 884, 0, 0, 0, 886, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1051, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1022, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 826, 826, 826, 826, 826, 826, 826, 826, 826, 0, 1390, 1390, 1390, 1390, 1390, 1390, 1390, 1390, 1390, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "12288": [0, 0, 0, 368, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 849, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "65280": [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]};

const ZERO_WIDTH = (cp: number) =>
  cp === 0x200b || cp === 0x200d || cp === 0xfeff ||
  (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) ||
  (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
  (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xfe20 && cp <= 0xfe2f);

const WIDE = (cp: number) =>
  (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0x1f000 && cp <= 0x1faff) ||
  cp >= 0x20000;

/** Width of one code point in ems, before the safety factor. */
function charEm(cp: number): number {
  if (ZERO_WIDTH(cp)) return 0;
  for (const start of Object.keys(WIDTHS)) {
    const base = Number(start);
    const table = WIDTHS[base]!;
    if (cp >= base && cp < base + table.length && table[cp - base]) return table[cp - base]! / 1000;
  }
  if (WIDE(cp)) return 1;
  if (cp >= 0x2500 && cp <= 0x27bf) return 0.9;
  return 0.56;
}

export interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: boolean;
  /** Inline math: drawn in the italic face like the transcript's code-span stand-in. */
  math?: boolean;
}

/** Measured width of `text` at `size`, in CSS pixels. Overestimates on purpose. */
export function measureText(text: string, size: number, style: RunStyle = {}): number {
  if (style.code) {
    let units = 0;
    for (const ch of text) units += ZERO_WIDTH(ch.codePointAt(0)!) ? 0 : WIDE(ch.codePointAt(0)!) ? 2 : 1;
    return units * MONO_ADVANCE * size * 1.01;
  }
  let em = 0;
  let joinNext = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x200d) { joinNext = true; continue; }
    if (joinNext) { joinNext = false; continue; }
    em += charEm(cp);
  }
  return em * size * (style.bold ? 1.15 : 1.05);
}

// --- Inline parsing ---------------------------------------------------------

export interface Run extends RunStyle {
  text: string;
}

const IMAGE_RE = /!\[([^\]]*)\]\(\s*(<[^>\n]*>|[^)\s]*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

function unescapeMd(text: string): string {
  return text.replace(/\\([\\`*{}\[\]()#+\-.!|~<>])/g, "$1");
}

const HTML_PAIR = /<(b|strong|i|em|code|span|sub|sup|u|s|small|mark|a|details|summary)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;

/** Raw HTML: paired formatting tags keep only their text; a lone `<b>` in prose stays text. */
function stripHtml(text: string): string {
  let out = text.replace(/<br\s*\/?>/gi, " ");
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(HTML_PAIR, "$2");
  }
  return out;
}

/** Inline Markdown to styled runs. Links keep their label; raw HTML keeps only its text. */
export function parseInline(text: string): Run[] {
  const runs: Run[] = [];
  const push = (value: string, style: RunStyle = {}) => {
    if (!value) return;
    const last = runs.at(-1);
    if (last && sameStyle(last, style)) last.text += value;
    else runs.push({ text: value, ...style });
  };
  const walk = (source: string, style: RunStyle) => {
    let rest = source;
    while (rest) {
      const match = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|\*([^*\n]+?)\*|_([^_\n]+?)_|~~([\s\S]+?)~~|\[([^\]\n]+)\]\((?:<[^>\n]*>|[^)\s]+)(?:\s+"[^"]*")?\)|<((?:https?|mailto):[^>\s]+)>|(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])|\\([\\`*{}\[\]()#+\-.!|~<>])/.exec(rest);
      if (!match) { push(unescapeMd(stripHtml(rest)), style); return; }
      push(unescapeMd(stripHtml(rest.slice(0, match.index))), style);
      if (match[2] !== undefined) push(match[2].replace(/^ | $/g, ""), { ...style, code: true });
      else if (match[3] !== undefined || match[4] !== undefined) walk(match[3] ?? match[4]!, { ...style, bold: true });
      else if (match[5] !== undefined || match[6] !== undefined) walk(match[5] ?? match[6]!, { ...style, italic: true });
      else if (match[7] !== undefined) walk(match[7], { ...style, strike: true });
      else if (match[8] !== undefined) walk(match[8], { ...style, link: true });
      else if (match[9] !== undefined) push(match[9], { ...style, link: true });
      else if (match[10] !== undefined) push(match[10], { ...style, link: true });
      else if (match[11] !== undefined) push(match[11], style);
      rest = rest.slice(match.index + match[0].length);
    }
  };
  walk(text, {});
  return runs;
}

function sameStyle(a: RunStyle, b: RunStyle): boolean {
  return !!a.bold === !!b.bold && !!a.italic === !!b.italic && !!a.code === !!b.code &&
    !!a.strike === !!b.strike && !!a.link === !!b.link && !!a.math === !!b.math;
}

const runsText = (runs: Run[]) => runs.map((r) => r.text).join("");
/** Inline code renders a step smaller than body text, in both measure and draw. */
const runSize = (run: RunStyle, size: number) => (run.code ? size * 0.88 : size);
const runsWidth = (runs: Run[], size: number) => runs.reduce((n, r) => n + measureText(r.text, runSize(r, size), r), 0);

/** Word-wrap runs into lines of positioned runs. A word wider than the line breaks by glyph. */
interface PlacedRun extends Run { x: number }
interface Line { runs: PlacedRun[]; width: number }

function wrapRuns(runs: Run[], maxWidth: number, size: number): Line[] {
  const words: { run: Run; text: string; width: number; spaceBefore: boolean }[] = [];
  for (const run of runs) {
    for (const piece of run.text.split(/(\s+)/)) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        words.push({ run, text: "", width: measureText(" ", runSize(run, size), run), spaceBefore: true });
      } else words.push({ run, text: piece, width: measureText(piece, runSize(run, size), run), spaceBefore: false });
    }
  }
  const lines: Line[] = [];
  let line: PlacedRun[] = [];
  let x = 0;
  let pendingSpace = 0;
  const flush = () => { lines.push({ runs: line, width: x }); line = []; x = 0; pendingSpace = 0; };
  const place = (run: Run, text: string, width: number) => {
    const last = line.at(-1);
    if (last && sameStyle(last, run) && Math.abs(last.x + measureText(last.text, runSize(last, size), last) - x) < 0.01) last.text += text;
    else line.push({ ...run, text, x });
    x += width;
  };
  for (const word of words) {
    if (word.spaceBefore) { pendingSpace = word.width; continue; }
    if (line.length && x + pendingSpace + word.width > maxWidth) flush();
    if (line.length && pendingSpace) { place(word.run, " ", pendingSpace); }
    pendingSpace = 0;
    if (word.width <= maxWidth) { place(word.run, word.text, word.width); continue; }
    // One word wider than the line: break it by glyph clusters.
    let chunk = "";
    for (const ch of word.text) {
      const w = measureText(chunk + ch, runSize(word.run, size), word.run);
      if (chunk && x + w > maxWidth) { place(word.run, chunk, measureText(chunk, runSize(word.run, size), word.run)); flush(); chunk = ch; }
      else chunk += ch;
    }
    if (chunk) place(word.run, chunk, measureText(chunk, runSize(word.run, size), word.run));
  }
  if (line.length || !lines.length) flush();
  return lines;
}

// --- Block parsing ----------------------------------------------------------

type Block =
  | { kind: "heading"; level: number; runs: Run[] }
  | { kind: "paragraph"; runs: Run[] }
  | { kind: "code"; language: string; code: string }
  | { kind: "diagram"; source: string }
  | { kind: "svg"; source: string }
  | { kind: "formula"; tex: string; source: string }
  | { kind: "image"; alt: string; target: string }
  | { kind: "table"; table: ParsedTable }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: Block[]; label?: string }
  | { kind: "rule" };

interface ListItem {
  runs: Run[];
  checked?: boolean;
  children: Block[];
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)[^\n]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const FOOTNOTE_DEF = /^ {0,3}\[\^([^\]]+)\]:[ \t]*(.*)$/;

function fenceClose(line: string, marker: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1]![0] === marker[0] && m[1]!.length >= marker.length;
}

/** Images inside a paragraph become their own blocks, in order (the transcript's own split). */
function paragraphBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let last = 0;
  for (const match of text.matchAll(IMAGE_RE)) {
    const raw = match[2]!;
    const target = (raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw).trim();
    if (!target) continue;
    const before = text.slice(last, match.index).trim();
    if (before) blocks.push({ kind: "paragraph", runs: parseInline(before.replace(/\n/g, " ")) });
    blocks.push({ kind: "image", alt: match[1]!.trim(), target });
    last = match.index + match[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest) blocks.push({ kind: "paragraph", runs: parseInline(rest.replace(/\n/g, " ")) });
  if (!blocks.length && text.trim()) blocks.push({ kind: "paragraph", runs: parseInline(text.trim().replace(/\n/g, " ")) });
  return blocks;
}

function parseList(lines: string[], start: number, baseIndent: number): { block: Block; next: number } {
  const items: ListItem[] = [];
  let ordered = false;
  let startNumber = 1;
  let i = start;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i]!);
    if (!m) break;
    const indent = m[1]!.replace(/\t/g, "    ").length;
    if (indent < baseIndent) break;
    if (indent > baseIndent && items.length) {
      // A deeper list belongs to the previous item.
      const child = parseList(lines, i, indent);
      items[items.length - 1]!.children.push(child.block);
      i = child.next;
      continue;
    }
    ordered = /\d/.test(m[2]!);
    if (items.length === 0 && ordered) startNumber = parseInt(m[2]!, 10) || 1;
    let text = m[3]!;
    const task = /^\[([ xX])\][ \t]+(.*)$/.exec(text);
    const checked = task ? task[1]!.toLowerCase() === "x" : undefined;
    if (task) text = task[2]!;
    const item: ListItem = { runs: parseInline(text), children: [], ...(checked !== undefined ? { checked } : {}) };
    items.push(item);
    i++;
    // Continuation lines indented under the item fold into its text or children.
    while (i < lines.length) {
      const line = lines[i]!;
      if (!line.trim()) { i++; continue; }
      const next = LIST_ITEM.exec(line);
      const lineIndent = /^(\s*)/.exec(line)![1]!.replace(/\t/g, "    ").length;
      if (next && lineIndent <= baseIndent) break;
      if (next && lineIndent > baseIndent) {
        const child = parseList(lines, i, lineIndent);
        item.children.push(child.block);
        i = child.next;
        continue;
      }
      if (lineIndent > baseIndent) { item.runs.push(...parseInline(" " + line.trim())); i++; continue; }
      break;
    }
  }
  return { block: { kind: "list", ordered, start: startNumber, items }, next: i };
}

function parseMarkdownBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split("\n");
  const footnotes = new Map<string, string>();
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    if (!para.length) return;
    const joined = para.join("\n");
    para = [];
    for (const segment of splitTables(joined)) {
      if (segment.kind === "table") blocks.push({ kind: "table", table: segment.table });
      else blocks.push(...paragraphBlocks(segment.text));
    }
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flushPara();
      const language = (fence[2] ?? "").toLowerCase();
      const body: string[] = [];
      i++;
      while (i < lines.length && !fenceClose(lines[i]!, fence[1]!)) body.push(lines[i++]!);
      i++;
      const code = body.join("\n");
      if (language === "mermaid") blocks.push({ kind: "diagram", source: code });
      else if (isSvgLanguage(language)) blocks.push({ kind: "svg", source: code });
      else blocks.push({ kind: "code", language, code });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      blocks.push({ kind: "heading", level: heading[1]!.length, runs: parseInline(heading[2]!.replace(/[ \t]+#+[ \t]*$/, "")) });
      i++;
      continue;
    }
    if (RULE.test(line)) { flushPara(); blocks.push({ kind: "rule" }); i++; continue; }
    const footnote = FOOTNOTE_DEF.exec(line);
    if (footnote) { flushPara(); footnotes.set(footnote[1]!, footnote[2]!); i++; continue; }
    if (QUOTE.test(line)) {
      flushPara();
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(lines[i++]!.replace(QUOTE, ""));
      let label: string | undefined;
      const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/i.exec(inner[0] ?? "");
      if (alert) {
        label = alert[1]![0]!.toUpperCase() + alert[1]!.slice(1).toLowerCase();
        inner[0] = inner[0]!.slice(alert[0].length);
      }
      blocks.push({ kind: "quote", blocks: parseMarkdownBlocks(inner.join("\n")), ...(label ? { label } : {}) });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flushPara();
      const parsed = parseList(lines, i, item[1]!.replace(/\t/g, "    ").length);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }
    if (!line.trim()) { flushPara(); i++; continue; }
    para.push(line);
    i++;
  }
  flushPara();
  if (footnotes.size) {
    const notes: Block[] = [...footnotes.entries()].map(([id, body]) => ({
      kind: "paragraph",
      runs: [{ text: `[${id}] `, bold: true }, ...parseInline(body)],
    }));
    blocks.push({ kind: "rule" }, ...notes);
  }
  return blocks;
}

function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  for (const segment of splitMath(markdown)) {
    if (segment.kind === "math") blocks.push({ kind: "formula", tex: segment.tex, source: segment.source });
    else blocks.push(...parseMarkdownBlocks(segment.text));
  }
  return blocks;
}

function collectNeeds(blocks: Block[], needs: { diagrams: string[]; formulas: string[]; images: string[] }) {
  for (const block of blocks) {
    if (block.kind === "diagram" && !needs.diagrams.includes(block.source)) needs.diagrams.push(block.source);
    else if (block.kind === "formula" && !needs.formulas.includes(block.tex)) needs.formulas.push(block.tex);
    else if (block.kind === "image" && !needs.images.includes(block.target)) needs.images.push(block.target);
    else if (block.kind === "quote") collectNeeds(block.blocks, needs);
    else if (block.kind === "list") for (const item of block.items) collectNeeds(item.children, needs);
  }
}

/** What the platform must render or fetch before building: diagram sources, TeX, image targets. */
export function shareCardNeeds(markdown: string): { diagrams: string[]; formulas: string[]; images: string[] } {
  const needs = { diagrams: [] as string[], formulas: [] as string[], images: [] as string[] };
  collectNeeds(parseBlocks(markdown), needs);
  return needs;
}

// --- Layout -----------------------------------------------------------------

interface Ctx {
  palette: SharePalette;
  assets: ShareAssets;
  width: number;
  contentWidth: number;
  maxPageHeight: number;
  figureSeq: number;
}

/** A laid-out block: fixed height, draws at a y offset, and may split across pages. */
interface LaidOut {
  height: number;
  draw: (y: number) => string;
  split?: (room: number) => { head: LaidOut; tail: LaidOut } | null;
}

const esc = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (n: number) => Math.round(n * 100) / 100;

function textEl(ctx: Ctx, line: Line, x: number, top: number, size: number, lineHeight: number, color: string, align: "left" | "center" | "right" = "left", width = 0): string {
  const baseline = top + (lineHeight - size) / 2 + size * 0.8;
  const startX = align === "center" ? x + (width - line.width) / 2 : align === "right" ? x + width - line.width : x;
  let out = "";
  for (const run of line.runs) {
    const rs = runSize(run, size);
    const rx = startX + run.x;
    if (run.code) {
      const w = measureText(run.text, rs, run);
      out += `<rect x="${num(rx - 3)}" y="${num(top + (lineHeight - rs * 1.35) / 2)}" width="${num(w + 6)}" height="${num(rs * 1.35)}" rx="4" fill="${ctx.palette.surface}"/>`;
    }
    const fill = run.link ? ctx.palette.accent : color;
    const weight = run.bold ? ` font-weight="600"` : "";
    const style = run.italic || run.math ? ` font-style="italic"` : "";
    const family = run.code ? ` font-family="${esc(ctx.palette.monoFamily ?? "ui-monospace, monospace")}"` : "";
    const decoration = run.strike ? ` text-decoration="line-through"` : run.link ? ` text-decoration="underline"` : "";
    out += `<text x="${num(rx)}" y="${num(baseline)}" font-size="${num(rs)}" fill="${fill}"${weight}${style}${family}${decoration}>${esc(run.text)}</text>`;
  }
  return out;
}

function linesBlock(ctx: Ctx, runs: Run[], x: number, width: number, size: number, lineHeight: number, color: string, align: "left" | "center" | "right" = "left"): LaidOut {
  const lines = wrapRuns(runs, width, size);
  const make = (slice: Line[]): LaidOut => ({
    height: slice.length * lineHeight,
    draw: (y) => slice.map((line, i) => textEl(ctx, line, x, y + i * lineHeight, size, lineHeight, color, align, width)).join(""),
    split: (room) => {
      const fit = Math.floor(room / lineHeight);
      if (fit <= 0 || fit >= slice.length) return null;
      return { head: make(slice.slice(0, fit)), tail: make(slice.slice(fit)) };
    },
  });
  return make(lines);
}

function stack(parts: { block: LaidOut; gap: number }[]): LaidOut {
  const total = parts.reduce((n, p) => n + p.block.height + p.gap, 0) - (parts.length ? parts[parts.length - 1]!.gap : 0);
  return {
    height: Math.max(0, total),
    draw: (y) => {
      let cursor = y;
      let out = "";
      for (const part of parts) { out += part.block.draw(cursor); cursor += part.block.height + part.gap; }
      return out;
    },
    split: (room) => {
      let used = 0;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (used + part.block.height <= room) { used += part.block.height + part.gap; continue; }
        const inner = part.block.split?.(room - used);
        if (inner && inner.head.height > 0) {
          return {
            head: stack([...parts.slice(0, i), { block: inner.head, gap: 0 }]),
            tail: stack([{ block: inner.tail, gap: part.gap }, ...parts.slice(i + 1)]),
          };
        }
        if (i === 0) return null;
        return { head: stack(parts.slice(0, i)), tail: stack(parts.slice(i)) };
      }
      return null;
    },
  };
}

const HEADING_SIZES = [26, 22, 18.5, 16.5, 15.5, 15.5];

function layoutCode(ctx: Ctx, language: string, code: string, x: number, width: number): LaidOut {
  const pad = 14;
  const headerH = language ? 24 : 8;
  const innerW = width - pad * 2;
  const charW = MONO_ADVANCE * CODE_SIZE * 1.01;
  const maxChars = Math.max(8, Math.floor(innerW / charW));
  // Tokenize once, then cut into visual lines (wrapping long lines, never truncating).
  const tokens = codeTokens(code.replace(/\t/g, "  "), language);
  type Seg = { text: string; kind: string };
  const visual: Seg[][] = [];
  let current: Seg[] = [];
  let col = 0;
  const pushLine = () => { visual.push(current); current = []; col = 0; };
  for (const token of tokens) {
    for (const piece of token.text.split("\n")) {
      let rest = piece;
      while (rest.length) {
        const room = maxChars - col;
        if (room <= 0) { pushLine(); continue; }
        const take = rest.slice(0, room);
        current.push({ text: take, kind: token.kind });
        col += take.length;
        rest = rest.slice(room);
        if (rest.length) pushLine();
      }
      if (piece !== token.text.split("\n").at(-1) || token.text.endsWith("\n")) { /* newline handled below */ }
      if (token.text.includes("\n") && piece !== token.text.split("\n").at(-1)) pushLine();
    }
  }
  if (current.length || !visual.length) pushLine();
  const colors: Record<string, string> = {
    plain: ctx.palette.codeText,
    keyword: ctx.palette.syntax.keyword,
    string: ctx.palette.syntax.string,
    comment: ctx.palette.syntax.comment,
    number: ctx.palette.syntax.number,
  };
  const make = (slice: Seg[][], first: boolean): LaidOut => ({
    height: (first ? headerH : 8) + slice.length * CODE_LINE + 10,
    draw: (y) => {
      const h = (first ? headerH : 8) + slice.length * CODE_LINE + 10;
      let out = `<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(h)}" rx="10" fill="${ctx.palette.surface}"/>`;
      if (first && language) out += `<text x="${num(x + pad)}" y="${num(y + 16)}" font-size="11" fill="${ctx.palette.muted}" font-family="${esc(ctx.palette.monoFamily ?? "ui-monospace, monospace")}">${esc(language)}</text>`;
      slice.forEach((segs, i) => {
        const baseline = y + (first ? headerH : 8) + i * CODE_LINE + CODE_SIZE * 0.82;
        // One flowing text per line: the rasterizer's mono face sets the spacing,
        // so tokens can never drift apart the way absolute positions can.
        const tspans = segs.map((seg) => `<tspan fill="${colors[seg.kind] ?? colors.plain}">${esc(seg.text)}</tspan>`).join("");
        out += `<text x="${num(x + pad)}" y="${num(baseline)}" font-size="${CODE_SIZE}" font-family="${esc(ctx.palette.monoFamily ?? "ui-monospace, monospace")}" xml:space="preserve">${tspans}</text>`;
      });
      return out;
    },
    split: (room) => {
      const fit = Math.floor((room - (first ? headerH : 8) - 10) / CODE_LINE);
      if (fit <= 0 || fit >= slice.length) return null;
      return { head: make(slice.slice(0, fit), first), tail: make(slice.slice(fit), false) };
    },
  });
  return make(visual, true);
}

function layoutTable(ctx: Ctx, table: ParsedTable, x: number, width: number): LaidOut {
  const cols = table.header.length;
  const padX = 10;
  const padY = 7;
  const size = 14;
  const lineH = 20;
  const headerRuns = table.header.map((cell) => parseInline(cell));
  const rowRuns = table.rows.map((row) => row.map((cell) => parseInline(cell)));
  const natural = headerRuns.map((runs, c) => Math.max(56, Math.min(320, Math.max(runsWidth(runs, size), ...rowRuns.map((r) => runsWidth(r[c] ?? [], size))) + padX * 2)));
  const widths = [...natural];
  let total = widths.reduce((a, b) => a + b, 0);
  if (total < width) {
    // Tables span the card like they span the transcript column: spare width
    // goes to columns in proportion to what they asked for.
    const spare = width - total;
    for (let i = 0; i < cols; i++) widths[i] = widths[i]! + (spare * widths[i]!) / total;
    total = width;
  }
  if (total > width) {
    // Shrink the widest columns first; cells wrap instead of overflowing.
    const order = widths.map((w, i) => i).sort((a, b) => widths[b]! - widths[a]!);
    let excess = total - width;
    for (const i of order) {
      if (excess <= 0) break;
      const cut = Math.min(excess, Math.max(0, widths[i]! - 56));
      widths[i]! -= cut;
      excess -= cut;
    }
    total = widths.reduce((a, b) => a + b, 0);
    if (total > width) {
      const scale = width / total;
      for (let i = 0; i < cols; i++) widths[i] = Math.max(30, widths[i]! * scale);
    }
  }
  const cellLines = (runs: Run[], c: number) => wrapRuns(runs, widths[c]! - padX * 2, size);
  const headerCells = headerRuns.map((runs, c) => cellLines(runs.map((r) => ({ ...r, bold: true })), c));
  const bodyCells = rowRuns.map((row) => row.map((runs, c) => cellLines(runs, c)));
  const rowHeight = (cells: Line[][]) => Math.max(...cells.map((l) => l.length)) * lineH + padY * 2;
  const headerH = rowHeight(headerCells);
  const colX: number[] = [];
  widths.reduce((acc, w, i) => (colX[i] = acc, acc + w), x);
  const drawRow = (cells: Line[][], y: number, header: boolean): string => {
    const h = rowHeight(cells);
    let out = header ? `<rect x="${num(x)}" y="${num(y)}" width="${num(widths.reduce((a, b) => a + b, 0))}" height="${num(h)}" fill="${ctx.palette.surface}"/>` : "";
    cells.forEach((lines, c) => {
      const align = table.alignments[c] === "center" ? "center" : table.alignments[c] === "right" ? "right" : "left";
      lines.forEach((line, i) => {
        out += textEl(ctx, line, colX[c]! + padX, y + padY + i * lineH, size, lineH, ctx.palette.text, align, widths[c]! - padX * 2);
      });
    });
    out += `<line x1="${num(x)}" y1="${num(y + h)}" x2="${num(x + widths.reduce((a, b) => a + b, 0))}" y2="${num(y + h)}" stroke="${ctx.palette.border}" stroke-width="1"/>`;
    return out;
  };
  const make = (rows: Line[][][]): LaidOut => ({
    height: headerH + rows.reduce((n, r) => n + rowHeight(r), 0),
    draw: (y) => {
      let out = drawRow(headerCells, y, true);
      let cursor = y + headerH;
      for (const row of rows) { out += drawRow(row, cursor, false); cursor += rowHeight(row); }
      return out;
    },
    split: (room) => {
      let used = headerH;
      let fit = 0;
      while (fit < rows.length && used + rowHeight(rows[fit]!) <= room) { used += rowHeight(rows[fit]!); fit++; }
      if (fit <= 0 || fit >= rows.length) return null;
      return { head: make(rows.slice(0, fit)), tail: make(rows.slice(fit)) };
    },
  });
  return make(bodyCells);
}

/** Strip anything executable from a figure's SVG and prefix its ids so figures never collide. */
function embedFigure(ctx: Ctx, figure: ShareFigure, x: number, y: number, width: number, height: number): string {
  if (figure.dataUri) return `<image x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(height)}" href="${figure.dataUri}"/>`;
  const svg = figure.svg ?? "";
  const open = /<svg\b([^>]*)>/.exec(svg);
  const viewBox = open ? /viewBox="([^"]+)"/.exec(open[1]!)?.[1] : undefined;
  const inner = open ? svg.slice(open.index + open[0].length, svg.lastIndexOf("</svg>")) : svg;
  const prefix = `f${ctx.figureSeq++}-`;
  const cleaned = inner
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son\w+="[^"]*"/gi, "")
    .replace(/\s(?:href|xlink:href)="(?!#)[^"]*"/gi, "")
    .replace(/@import[^;]+;/gi, "")
    .replace(/id="([^"]+)"/g, `id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`)
    .replace(/href="#([^"]+)"/g, `href="#${prefix}$1"`);
  const box = viewBox ?? `0 0 ${figure.width} ${figure.height}`;
  return `<svg x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(height)}" viewBox="${esc(box)}">${cleaned}</svg>`;
}

function layoutFigure(ctx: Ctx, figure: ShareFigure | null, fallback: () => LaidOut, x: number, width: number, maxHeight: number, framed: boolean): LaidOut {
  if (!figure || figure.width <= 0 || figure.height <= 0) return fallback();
  const pad = framed ? 14 : 0;
  const scale = Math.min(1.6, (width - pad * 2) / figure.width, maxHeight / figure.height);
  const w = figure.width * scale;
  const h = figure.height * scale;
  return {
    height: h + pad * 2,
    draw: (y) => {
      const fx = x + (width - w) / 2;
      const frame = framed ? `<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(h + pad * 2)}" rx="10" fill="${ctx.palette.surface}"/>` : "";
      return frame + embedFigure(ctx, figure, fx, y + pad, w, h);
    },
  };
}

function layoutBlock(ctx: Ctx, block: Block, x: number, width: number): LaidOut {
  const pageRoom = ctx.maxPageHeight - PADDING * 2 - FOOTER_HEIGHT;
  switch (block.kind) {
    case "heading": {
      const size = HEADING_SIZES[block.level - 1]!;
      const runs = block.runs.map((r) => ({ ...r, bold: true }));
      return linesBlock(ctx, runs, x, width, size, size * 1.28, ctx.palette.text);
    }
    case "paragraph":
      return linesBlock(ctx, block.runs, x, width, BODY_SIZE, BODY_LINE, ctx.palette.text);
    case "code":
      return layoutCode(ctx, block.language, block.code, x, width);
    case "diagram": {
      const figure = ctx.assets.diagrams?.get(block.source) ?? null;
      return layoutFigure(ctx, figure, () => layoutCode(ctx, "mermaid", block.source, x, width), x, width, Math.min(560, pageRoom - 28), true);
    }
    case "svg": {
      // Same whitelist rebuild as the transcript (#338): the sanitized picture embeds as a
      // figure; anything undrawable stays source code, exactly as in the transcript.
      const result = renderSvgFence(block.source, ctx.palette.dark, ctx.palette.text);
      const figure = result.kind === "picture" ? { svg: result.picture.svg, width: result.picture.width, height: result.picture.height } : null;
      return layoutFigure(ctx, figure, () => layoutCode(ctx, "svg", block.source, x, width), x, width, Math.min(560, pageRoom - 28), true);
    }
    case "formula": {
      const figure = ctx.assets.formulas?.get(block.tex) ?? null;
      return layoutFigure(ctx, figure, () => {
        const inner = linesBlock(ctx, [{ text: block.tex, math: true }], x + 14, width - 28, 14.5, 21, ctx.palette.text, "center");
        return {
          height: inner.height + 20,
          draw: (y) => `<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(inner.height + 20)}" rx="10" fill="${ctx.palette.surface}"/>` + inner.draw(y + 10),
          split: inner.split,
        };
      }, x, width, 160, false);
    }
    case "image": {
      const asset = ctx.assets.images?.get(block.target) ?? null;
      if (!asset) {
        const label = block.alt || "Image";
        const inner = linesBlock(ctx, [{ text: label, italic: true }], x + 14, width - 28, 13.5, 19, ctx.palette.muted, "center");
        return {
          height: inner.height + 28,
          draw: (y) => `<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(inner.height + 28)}" rx="10" fill="${ctx.palette.surface}"/>` + inner.draw(y + 14),
        };
      }
      const scale = Math.min(1.6, width / asset.width, Math.min(560, pageRoom) / asset.height);
      const w = asset.width * scale;
      const h = asset.height * scale;
      return {
        height: h,
        draw: (y) => `<image x="${num(x + (width - w) / 2)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" href="${asset.dataUri}"/>`,
      };
    }
    case "table":
      return layoutTable(ctx, block.table, x, width);
    case "rule":
      return { height: 13, draw: (y) => `<line x1="${num(x)}" y1="${num(y + 6)}" x2="${num(x + width)}" y2="${num(y + 6)}" stroke="${ctx.palette.border}" stroke-width="1"/>` };
    case "quote": {
      const inner = stack(block.blocks.map((b, i) => ({ block: layoutBlock(ctx, b, x + 18, width - 18), gap: i === block.blocks.length - 1 ? 0 : 10 })));
      const labelBlock = block.label ? linesBlock(ctx, [{ text: block.label, bold: true }], x + 18, width - 18, 13, 18, ctx.palette.accent) : null;
      const body = labelBlock ? stack([{ block: labelBlock, gap: 4 }, { block: inner, gap: 0 }]) : inner;
      return {
        height: body.height,
        draw: (y) => `<rect x="${num(x)}" y="${num(y)}" width="3" height="${num(body.height)}" rx="1.5" fill="${ctx.palette.accent}"/>` + body.draw(y),
        split: body.split ? (room) => {
          const parts = body.split!(room);
          if (!parts) return null;
          const wrap = (b: LaidOut): LaidOut => ({
            height: b.height,
            draw: (y) => `<rect x="${num(x)}" y="${num(y)}" width="3" height="${num(b.height)}" rx="1.5" fill="${ctx.palette.accent}"/>` + b.draw(y),
            split: b.split,
          });
          return { head: wrap(parts.head), tail: wrap(parts.tail) };
        } : undefined,
      };
    }
    case "list": {
      const markerW = 24;
      const items = block.items.map((item, index) => {
        const text = linesBlock(ctx, item.runs, x + markerW, width - markerW, BODY_SIZE, BODY_LINE, ctx.palette.text);
        const children = item.children.map((child) => layoutBlock(ctx, child, x + markerW, width - markerW));
        const body = children.length ? stack([{ block: text, gap: 6 }, ...children.map((c, i) => ({ block: c, gap: i === children.length - 1 ? 0 : 6 }))]) : text;
        return {
          height: body.height,
          draw: (y: number) => {
            let marker: string;
            if (item.checked !== undefined) {
              marker = `<rect x="${num(x + 3)}" y="${num(y + 5)}" width="13" height="13" rx="3.5" fill="${item.checked ? ctx.palette.accent : "none"}" stroke="${item.checked ? ctx.palette.accent : ctx.palette.faint}" stroke-width="1.4"/>` +
                (item.checked ? `<path d="M ${num(x + 6)} ${num(y + 11.5)} l 2.6 2.6 l 4.4 -5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>` : "");
            } else if (block.ordered) {
              marker = `<text x="${num(x + markerW - 6)}" y="${num(y + BODY_SIZE * 0.8 + (BODY_LINE - BODY_SIZE) / 2)}" font-size="${BODY_SIZE}" fill="${ctx.palette.muted}" text-anchor="end">${block.start + index}.</text>`;
            } else {
              marker = `<circle cx="${num(x + 9)}" cy="${num(y + BODY_LINE / 2)}" r="2.7" fill="${ctx.palette.muted}"/>`;
            }
            return marker + body.draw(y);
          },
          split: body.split,
        } as LaidOut;
      });
      return stack(items.map((item, i) => ({ block: item, gap: i === items.length - 1 ? 0 : 7 })));
    }
  }
}

function plainBlocks(text: string): Block[] {
  return text.split(/\n{2,}/).map((para) => ({
    kind: "paragraph" as const,
    runs: para.split("\n").flatMap((line, i) => (i === 0 ? [{ text: line }] : [{ text: " " }, { text: line }])),
  })).filter((b) => runsText(b.runs).trim());
}

/** Build the share card: SVG pages at `width`, paginated at block boundaries. */
export function buildShareCard(markdown: string, palette: SharePalette, assets: ShareAssets = {}, options: ShareCardOptions = {}): ShareCard {
  const width = options.width ?? DEFAULT_WIDTH;
  const maxPageHeight = options.maxPageHeight ?? DEFAULT_MAX_PAGE_HEIGHT;
  const ctx: Ctx = { palette, assets, width, contentWidth: width - PADDING * 2, maxPageHeight, figureSeq: 0 };
  const blocks = options.plain ? plainBlocks(markdown) : parseBlocks(markdown);
  const laid = blocks.map((block) => layoutBlock(ctx, block, PADDING, ctx.contentWidth));
  const room = maxPageHeight - PADDING * 2 - FOOTER_HEIGHT;
  const pages: LaidOut[][] = [];
  let page: LaidOut[] = [];
  let used = 0;
  const GAP = 14;
  const place = (block: LaidOut) => {
    const gap = page.length ? GAP : 0;
    if (used + gap + block.height <= room) { page.push(block); used += gap + block.height; return; }
    const split = block.split?.(room - used - gap);
    if (split && split.head.height > 0) {
      page.push(split.head);
      pages.push(page);
      page = [];
      used = 0;
      place(split.tail);
      return;
    }
    if (page.length) { pages.push(page); page = []; used = 0; place(block); return; }
    // A single unsplittable block taller than a page: it gets its own oversized page.
    page.push(block);
    pages.push(page);
    page = [];
    used = 0;
  };
  for (const block of laid) place(block);
  if (page.length || !pages.length) pages.push(page);
  const font = esc(palette.fontFamily ?? "system-ui, -apple-system, 'Segoe UI', sans-serif");
  const svgPages = pages.map((blocksOnPage, index) => {
    const contentH = blocksOnPage.reduce((n, b, i) => n + b.height + (i ? GAP : 0), 0);
    const height = Math.ceil(PADDING + contentH + FOOTER_HEIGHT);
    let cursor = PADDING;
    let body = "";
    blocksOnPage.forEach((block, i) => {
      if (i) cursor += GAP;
      body += block.draw(cursor);
      cursor += block.height;
    });
    const footerY = height - FOOTER_HEIGHT + 12;
    const pageLabel = pages.length > 1 ? `<text x="${num(width - PADDING)}" y="${num(footerY + 15)}" font-size="12" fill="${palette.faint}" text-anchor="end">${index + 1} of ${pages.length}</text>` : "";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${font}">` +
      `<rect width="${width}" height="${height}" fill="${palette.background}"/>` + body +
      `<line x1="${PADDING}" y1="${num(footerY)}" x2="${width - PADDING}" y2="${num(footerY)}" stroke="${palette.border}" stroke-width="1"/>` +
      `<text x="${PADDING}" y="${num(footerY + 15)}" font-size="12" font-weight="600" fill="${palette.muted}">Koko</text>` + pageLabel + `</svg>`;
    return { svg, width, height };
  });
  return { pages: svgPages, paginated: pages.length > 1 };
}
