export const TAU = Math.PI * 2;
export const WORLD_RADIUS = 470;

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Shortest signed angle from a to b, in radians. */
export function angleDelta(a, b) {
  return Math.atan2(Math.sin(b - a), Math.cos(b - a));
}

export function angleLerp(a, b, t) {
  return a + angleDelta(a, b) * t;
}

export function damp(current, target, lambda, dt) {
  return lerp(current, target, 1 - Math.exp(-lambda * dt));
}

/** Small deterministic random generator (mulberry32). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x, y) {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

function valueNoise(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi);
  const b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1);
  const d = hash2(xi + 1, yi + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

export function fbm(x, y, octaves = 4) {
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

/**
 * Height of the island at world x/z. Sea level is y = 0.
 * The island sits inside a circular boundary, with a large volcanic
 * massif ("Emberpeak") just north-west of the centre.
 */
export function terrainHeight(x, z) {
  const d = Math.hypot(x, z);
  const mask = 1 - smoothstep(330, WORLD_RADIUS, d);

  const base = fbm(x * 0.0042 + 11.3, z * 0.0042 - 4.7, 5);
  const detail = fbm(x * 0.012 - 2.1, z * 0.012 + 8.4, 4);
  const ridgeRaw = fbm(x * 0.0065 + 30, z * 0.0065 + 20, 4);
  const ridge = 1 - Math.abs(ridgeRaw * 2 - 1);

  const dc = Math.hypot(x + 20, z + 50);
  const massif = 1 - smoothstep(0, 150, dc);

  let h = base * 34 + (detail - 0.5) * 11 + Math.pow(ridge, 3) * 26 + massif * massif * 34 - 15;
  // A shallow caldera at the summit of Emberpeak.
  h -= (1 - smoothstep(0, 22, dc)) * 15;
  h *= mask;

  return h - (1 - mask) * 8;
}

export const VOLCANO = { x: -20, z: -50 };

export function isLand(x, z, minHeight = 1.5) {
  return terrainHeight(x, z) > minHeight;
}
