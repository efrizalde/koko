// Rasterize once. During a pull the UI thread only selects paths, never rotates a bitmap.
export const grid = 19;
export const stages = 10;
export const steps = 32;
const center = (grid - 1) / 2;
function path(lit: (x: number, y: number) => boolean) {
  let d = "";
  for (let y = 0; y < grid; y++) {
    let start = -1;
    for (let x = 0; x <= grid; x++) {
      if (x < grid && lit(x - center, y - center)) {
        if (start < 0) start = x;
      } else if (start >= 0) {
        d += `M${start} ${y}h${x - start}v1H${start}z`;
        start = -1;
      }
    }
  }
  return d;
}

function ring(x: number, y: number) {
  const r = x * x + y * y;
  return r >= 37 && r <= 70;
}

// Clockwise from twelve o'clock. Close the gap behind the arrowhead, then
// shorten the bright part of the ring to one quarter as the center lights up.
function phase(x: number, y: number) {
  return (1 + Math.atan2(x, -y) / (Math.PI * 2)) % 1;
}

export const track = path(ring);
export const frames = Array.from({ length: stages + steps }, (_, frame) =>
  path((x, y) => {
    if (frame < 5) {
      if (y >= -2 && y <= 1 && Math.abs(x - 6) <= 1 - y && Math.abs(x - 6) < 4 - frame) return true;
      return ring(x, y) && (x <= 0 || y <= 0 || y >= 6 - frame);
    }
    const distance = Math.abs(x) + Math.abs(y);
    if (distance <= Math.min(3, frame - 6) && (distance <= 2 || x === 0 || y === 0)) return true;
    if (!ring(x, y)) return false;
    if (frame < stages) return phase(x, y) < 1 - (frame - 5) * 0.15;
    return (phase(x, y) + 1 - (frame - stages) / steps) % 1 < 0.25;
  }),
);

export function acceptsPull(distance: number, velocity: number) {
  "worklet";
  return distance >= 48 || (distance > 24 && velocity > 1200);
}

export function pullFrame(distance: number) {
  "worklet";
  return Math.round(Math.min(1, Math.max(0, (distance - 22) / 26)) * 5);
}
