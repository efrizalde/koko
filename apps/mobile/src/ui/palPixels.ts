// Each character is one cell of the original 36 × 30 sprout TV.
const tv = [
  "....................................",
  ".............lll....................",
  ".............lllll....ll............",
  "..............llll.lllll............",
  ".................lllllll........a...",
  ".................g.............aaa..",
  ".................g..............a...",
  ".........iiiiiiiigiiiiiiiii.........",
  "........iillllllllllllllllii........",
  ".......iillllllllllllllllllii.......",
  "..a....illliiiiiiiiiiiiiillli.......",
  ".aaa...illiiiiiiiiiiiiiiiilli.......",
  "..a....illiiiiiiiiiiiiiiiilli.......",
  ".......illiiilliiiiiilliiilli.......",
  ".......illiiilliiiiiilliiilli.......",
  ".......illiiilliiiiiilliiilli.......",
  ".......illippiiiliiliiippilli.......",
  ".......illiiiiiiilliiiiiiilli.......",
  ".......illiiiiiiiiiiiiiiiilli.......",
  ".......illliiiiiiiiiiiiiillli.......",
  ".......illlllllllllllllllllli.......",
  ".......iillllllllllllllllllii.......",
  "........iiggggggggggggggggii........",
  ".........iiiiiiiiiiiiiiiiii.........",
  "...........gggi......gggi...........",
  "...........gggi......gggi...........",
  ".....ssssssssssssssssssssssssss.....",
  "....................................",
  "....................................",
  "....................................",
];

const sleeping = tv.slice();
sleeping.splice(13, 6, tv[18], tv[18], ".......illiilllliiiilllliilli.......",
  ".......illippiiiiiiiiiippilli.......", tv[18], tv[17]);

// Pixel-hinted double K. Both diagonals hit their stems on the same scanline.
const logo = tv.map((row, y) => [...row].map((_, x) => {
  const dy = Math.abs(y - 14.5);
  if (dy > 10) return ".";
  return [8, 18].some(stem => Math.abs(x - stem) <= 1 ||
    Math.abs(x - stem - dy) <= 1.5) ? "k" : ".";
}).join(""));

// 3 × 3 bitmap type, with one cell of breathing room between symbols.
const glyphs = ["010111010", "001010100", "111000111", "010000010", "100010001", "000111000"];
export const lastFrame = 40;
export const inks = "kilgpas";

export function pixelFrame(frame: number, offline: boolean, seed: number) {
  const target = offline ? sleeping : tv;
  const rows = logo.slice();
  // Sweep through occupied tiles only. Stagger the erase and reveal by cell
  // while holding each complete glyph long enough to read at phone size.
  for (let y = 0; y < 30; y += 4) {
    for (let x = 0; x < 36; x += 4) {
      const hash = (x * 31 + y * 17 + seed * 13 + x * y) >>> 0;
      const start = Math.round(x * 0.64 + y * 0.18) + hash % 3;
      const age = frame - start;
      if (age <= 0) continue;
      const glyph = glyphs[(hash >>> 2) % glyphs.length];
      let occupied = false;
      for (let j = y; j < Math.min(y + 4, 30); j++) {
        if (/[^.]/.test(logo[j].slice(x, x + 4) + target[j].slice(x, x + 4))) occupied = true;
      }
      if (!occupied) continue;
      for (let j = y; j < Math.min(y + 4, 30); j++) {
        let strip = "";
        for (let i = x; i < x + 4; i++) {
          const phase = age - (i + j * 2 + hash) % 4;
          const lit = i - x < 3 && glyph[(j - y) * 3 + i - x] === "1";
          strip += phase <= 0 ? logo[j][i] : phase >= 7 ? target[j][i] : lit ? "k" : ".";
        }
        rows[j] = rows[j].slice(0, x) + strip + rows[j].slice(x + 4);
      }
    }
  }
  return rows;
}

// Merge contiguous pixels into horizontal runs. One path per ink, no view per pixel.
export function pixelPaths(rows: string[]) {
  const paths = Array<string>(inks.length).fill("");
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const start = x;
      const ink = inks.indexOf(row[x++]);
      while (row[x] === row[start]) x++;
      if (ink >= 0) paths[ink] += `M${start} ${y}h${x - start}v1H${start}z`;
    }
  });
  return paths.map(path => path || "M0 0");
}
