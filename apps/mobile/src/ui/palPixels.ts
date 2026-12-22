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

// Each green dot travels as a single character. Match nearby regions recursively
// so the left and right stems unfold into the corresponding sides of the TV.
export const lastFrame = 48;
export const inks = "kilgpas";
type Dot = { x: number; y: number; color: string };

function dots(rows: string[]) {
  const result: Dot[] = [];
  rows.forEach((row, y) => [...row].forEach((color, x) => {
    if ("klg".includes(color)) result.push({ x, y, color });
  }));
  return result;
}

function match(a: Dot[], b: Dot[], axis: "x" | "y" = "x"): [Dot, Dot][] {
  if (a.length === 1 || b.length === 1) {
    return a.length === 1 ? b.map(end => [a[0], end]) : a.map(start => [start, b[0]]);
  }
  const next = axis === "x" ? "y" : "x";
  const split = (points: Dot[]) => {
    points.sort((p, q) => p[axis] - q[axis] || p[next] - q[next]);
    return points.splice(Math.floor(points.length / 2));
  };
  const rightA = split(a);
  const rightB = split(b);
  return [...match(a, b, next), ...match(rightA, rightB, next)];
}

// Filled outlines of +, =, :, /, - and a square on a six-unit pixel.
const glyphs = [
  "m2 0h2v2h2v2h-2v2h-2v-2h-2v-2h2z",
  "m0 1h6v1h-6zm0 3h6v1h-6z",
  "m2 0h2v2h-2zm0 4h2v2h-2z",
  "m4 0h2l-4 6h-2z",
  "m0 2h6v2h-6z",
  "h6v6h-6z",
];
const routes = [tv, sleeping].map(rows => match(dots(logo), dots(rows)));

export function pixelFrame(frame: number, offline: boolean, seed: number) {
  const target = offline ? sleeping : tv;
  if (frame === 0) return pixelPaths(logo);
  if (frame === lastFrame) return pixelPaths(target);
  const paths = Array<string>(inks.length).fill("");
  const t = frame / lastFrame;
  routes[Number(offline)].forEach(([from, to], i) => {
    const hash = (i * 73 + seed * 17) % 101;
    const local = Math.min(1, Math.max(0, (t - hash * 0.0012) / 0.88));
    const u = Math.min(1, Math.max(0, (local - 0.16) / 0.68));
    const ease = u * u * (3 - 2 * u);
    const x = Math.round(6 * (from.x + (to.x - from.x) * ease));
    const y = Math.round(6 * (from.y + (to.y - from.y) * ease));
    const solid = local < 0.06 || local > 0.94;
    const shape = solid ? 5 : (hash + Math.floor(local * 5)) % 5;
    const color = local > 0.94 ? to.color : "k";
    paths[inks.indexOf(color)] += `M${x} ${y}${glyphs[shape]}`;
  });
  // The screen, cheeks, stars and shadow settle behind the arriving glyphs.
  if (t > 0.6) {
    const detail = pixelPaths(target);
    for (const color of "ipas") {
      const i = inks.indexOf(color);
      paths[i] = detail[i];
    }
  }
  return paths.map(path => path || "M0 0");
}

// Merge contiguous pixels into horizontal runs. One path per ink, no view per pixel.
export function pixelPaths(rows: string[]) {
  const paths = Array<string>(inks.length).fill("");
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const start = x;
      const ink = inks.indexOf(row[x++]);
      while (row[x] === row[start]) x++;
      if (ink >= 0) paths[ink] += `M${start * 6} ${y * 6}h${(x - start) * 6}v6H${start * 6}z`;
    }
  });
  return paths.map(path => path || "M0 0");
}
