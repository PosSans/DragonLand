import * as THREE from 'three';

const TAU = Math.PI * 2;

// ------------------------------------------------------------------ Noise core

function hashInt(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function wrapInt(i, period) {
  return ((i % period) + period) % period;
}

/** Tileable value noise. u and v wrap at 1. */
function valueTile(u, v, period, seed) {
  const x = u * period;
  const y = v * period;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const ux = xf * xf * (3 - 2 * xf);
  const uy = yf * yf * (3 - 2 * yf);
  const x0 = wrapInt(xi, period);
  const x1 = wrapInt(xi + 1, period);
  const y0 = wrapInt(yi, period);
  const y1 = wrapInt(yi + 1, period);
  const a = hashInt(x0, y0, seed);
  const b = hashInt(x1, y0, seed);
  const c = hashInt(x0, y1, seed);
  const d = hashInt(x1, y1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/** Tileable fractal noise in 0..1. */
function fbmTile(u, v, period, octaves, seed) {
  let amp = 0.5;
  let sum = 0;
  let norm = 0;
  let p = period;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueTile(u, v, p, seed + i * 31);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/** Tileable ridged fractal noise in 0..1. Sharp crests at 1, valleys at 0. */
function ridgedTile(u, v, period, octaves, seed) {
  let amp = 0.5;
  let sum = 0;
  let norm = 0;
  let p = period;
  for (let i = 0; i < octaves; i++) {
    const n = valueTile(u, v, p, seed + i * 53);
    sum += amp * (1 - Math.abs(n * 2 - 1));
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/** Tileable Worley noise. Returns the distance to the nearest and second cell point. */
function worleyTile(u, v, cells, seed) {
  const x = u * cells;
  const y = v * cells;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let f1 = 1e9;
  let f2 = 1e9;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox;
      const cy = yi + oy;
      const wx = wrapInt(cx, cells);
      const wy = wrapInt(cy, cells);
      const px = cx + 0.15 + 0.7 * hashInt(wx, wy, seed);
      const py = cy + 0.15 + 0.7 * hashInt(wx, wy, seed + 101);
      const d = Math.hypot(px - x, py - y);
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return { f1, f2 };
}

// ------------------------------------------------------------- Texture builders

function sampleHeight(heightFn, size) {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      h[y * size + x] = heightFn((x + 0.5) / size, v);
    }
  }
  return h;
}

/**
 * Build a tangent-space normal map from a tileable height function.
 * Central differences on the wrapped grid keep the result seamless.
 */
function makeNormalTexture(heightFn, { size = 256, strength = 1.5, repeat = [1, 1], anisotropy = 4 } = {}) {
  const h = sampleHeight(heightFn, size);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    const yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (h[yc + xp] - h[yc + xm]) * strength * size * 0.5;
      const dy = (h[yp + x] - h[ym + x]) * strength * size * 0.5;
      let nx = -dx;
      let ny = -dy;
      const inv = 1 / Math.hypot(nx, ny, 1);
      nx *= inv;
      ny *= inv;
      const nz = inv;
      const o = (yc + x) * 4;
      data[o] = Math.round((nx * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = THREE.NoColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Build a tileable greyscale detail map. It multiplies the material colour,
 * so values sit near 1 (bright) with darker grain in the low parts.
 */
function makeDetailTexture(heightFn, { size = 256, low = 0.74, high = 1.0, repeat = [1, 1], anisotropy = 4 } = {}) {
  const h = sampleHeight(heightFn, size);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < h.length; i++) {
    if (h[i] < min) min = h[i];
    if (h[i] > max) max = h[i];
  }
  const span = Math.max(1e-6, max - min);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < h.length; i++) {
    const t = (h[i] - min) / span;
    const c = Math.round((low + (high - low) * t) * 255);
    data[i * 4] = c;
    data[i * 4 + 1] = c;
    data[i * 4 + 2] = c;
    data[i * 4 + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Build a packed PBR map from a tileable height function:
 * R = ambient occlusion, G = roughness, B = metalness.
 * Three.js reads AO from R, roughness from G and metalness from B, so one
 * texture can drive all three inputs. All values are linear data.
 */
function makePbrTexture(heightFn, {
  size = 256,
  repeat = [1, 1],
  anisotropy = 4,
  ao = [0.7, 1],
  roughness = [0.65, 1],
  metalness = [1, 1],
} = {}) {
  const h = sampleHeight(heightFn, size);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < h.length; i++) {
    if (h[i] < min) min = h[i];
    if (h[i] > max) max = h[i];
  }
  const span = Math.max(1e-6, max - min);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < h.length; i++) {
    const t = (h[i] - min) / span;
    data[i * 4] = Math.round(THREE.MathUtils.lerp(ao[0], ao[1], t) * 255);
    data[i * 4 + 1] = Math.round(THREE.MathUtils.lerp(roughness[0], roughness[1], t) * 255);
    data[i * 4 + 2] = Math.round(THREE.MathUtils.lerp(metalness[0], metalness[1], t) * 255);
    data[i * 4 + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = THREE.NoColorSpace;
  texture.channel = 0; // Use the primary UV set for AO, roughness and metalness.
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Build a tileable emissive colour map from a height function.
 * Low parts glow dark red (cooled crust), high parts glow hot orange-yellow.
 */
function makeEmissiveTexture(heightFn, { size = 256, repeat = [1, 1], anisotropy = 4 } = {}) {
  const h = sampleHeight(heightFn, size);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < h.length; i++) {
    if (h[i] < min) min = h[i];
    if (h[i] > max) max = h[i];
  }
  const span = Math.max(1e-6, max - min);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < h.length; i++) {
    const t = (h[i] - min) / span;
    data[i * 4] = Math.round((0.2 + 0.8 * t) * 255);
    data[i * 4 + 1] = Math.round((0.02 + 0.6 * t * t) * 255);
    data[i * 4 + 2] = Math.round(0.2 * t * t * t * 255);
    data[i * 4 + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

// ------------------------------------------------------------- Height functions

function terrainHeightFn(u, v) {
  const base = fbmTile(u, v, 4, 5, 11);
  const ridge = ridgedTile(u, v, 3, 4, 19);
  return base * 0.6 + ridge * 0.4;
}

function waterHeightFn(u, v) {
  const swell = Math.sin(TAU * (4 * u + 2 * v) + 1.4 * Math.sin(TAU * 2 * v));
  const cross = Math.sin(TAU * (3 * v - 5 * u));
  return fbmTile(u, v, 3, 4, 5) + 0.26 * swell + 0.14 * cross;
}

function scaleHeightFn(u, v) {
  const { f1, f2 } = worleyTile(u, v, 8, 7);
  // Raised plate near the cell centre, with a crease where two cells meet.
  const plate = Math.min(1, (f2 - f1) * 1.9);
  const dome = 1 - Math.min(1, f1 * 1.9);
  const grain = fbmTile(u, v, 8, 3, 31);
  return plate * 0.55 + dome * 0.35 + grain * 0.1;
}

function membraneHeightFn(u, v) {
  const wrinkles = ridgedTile(u, v, 3, 4, 41);
  const leather = fbmTile(u, v, 6, 4, 47);
  return wrinkles * wrinkles * 0.6 + leather * 0.4;
}

function hornHeightFn(u, v) {
  // Long ridges run along the horn (v); the wobble keeps them from looking ruled.
  const ridges = Math.sin(TAU * (6 * u + 0.35 * Math.sin(TAU * 2 * v)));
  const grain = fbmTile(u, v, 4, 4, 9);
  return ridges * 0.5 + grain * 0.5;
}

function rockHeightFn(u, v) {
  const cracks = ridgedTile(u, v, 3, 5, 17);
  const lumps = fbmTile(u, v, 5, 4, 23);
  return cracks * 0.62 + lumps * 0.38;
}

function lavaHeightFn(u, v) {
  const churn = fbmTile(u, v, 3, 5, 61);
  const bubbles = ridgedTile(u, v, 2, 3, 67);
  const swirl = Math.sin(TAU * (2 * u + 3 * v) + 1.2 * Math.sin(TAU * u));
  return churn * 0.55 + bubbles * 0.3 + swirl * 0.15;
}

// ------------------------------------------------------------------ Public API

let cache = null;

/**
 * Build (once) and return every procedural texture the game uses.
 * Normal maps are linear data; detail maps are sRGB colour.
 */
export function getProceduralTextures(anisotropy = 4) {
  if (cache) return cache;
  const aniso = Math.min(8, Math.max(1, anisotropy || 1));

  cache = {
    // World terrain: fine grain over the vertex colours.
    terrainColor: makeDetailTexture(terrainHeightFn, { size: 256, low: 0.88, high: 1.0, repeat: [56, 56], anisotropy: aniso }),
    terrainNormal: makeNormalTexture(terrainHeightFn, { size: 256, strength: 0.5, repeat: [56, 56], anisotropy: aniso }),

    // Ocean: moving wave normals, separate from the colour streaks.
    waterNormal: makeNormalTexture(waterHeightFn, { size: 256, strength: 0.17, repeat: [20, 20], anisotropy: aniso }),

    // Dragon hide, wing membrane and horn keratin.
    scaleNormal: makeNormalTexture(scaleHeightFn, { size: 256, strength: 0.09, repeat: [4, 4], anisotropy: aniso }),
    membraneNormal: makeNormalTexture(membraneHeightFn, { size: 256, strength: 0.45, repeat: [2, 2], anisotropy: aniso }),
    hornNormal: makeNormalTexture(hornHeightFn, { size: 128, strength: 0.12, repeat: [2, 1], anisotropy: aniso }),

    // Rock, stone towers, obsidian fangs and tree bark.
    rockNormal: makeNormalTexture(rockHeightFn, { size: 256, strength: 0.45, repeat: [2, 2], anisotropy: aniso }),

    // Churning lava in the caldera.
    lavaNormal: makeNormalTexture(lavaHeightFn, { size: 256, strength: 0.24, repeat: [3, 3], anisotropy: aniso }),
    lavaEmissive: makeEmissiveTexture(lavaHeightFn, { size: 256, repeat: [3, 3], anisotropy: aniso }),

    // Packed PBR maps: R = ambient occlusion, G = roughness, B = metalness.
    terrainPbr: makePbrTexture(terrainHeightFn, {
      size: 256, repeat: [56, 56], anisotropy: aniso,
      ao: [0.82, 1], roughness: [0.72, 1], metalness: [0, 0],
    }),
    waterPbr: makePbrTexture(waterHeightFn, {
      size: 256, repeat: [20, 20], anisotropy: aniso,
      ao: [1, 1], roughness: [0.7, 1], metalness: [0, 0],
    }),
    scalePbr: makePbrTexture(scaleHeightFn, {
      size: 256, repeat: [4, 4], anisotropy: aniso,
      ao: [0.62, 1], roughness: [0.5, 1], metalness: [0.5, 1],
    }),
    membranePbr: makePbrTexture(membraneHeightFn, {
      size: 256, repeat: [2, 2], anisotropy: aniso,
      ao: [0.66, 1], roughness: [0.6, 1], metalness: [1, 1],
    }),
    hornPbr: makePbrTexture(hornHeightFn, {
      size: 128, repeat: [2, 1], anisotropy: aniso,
      ao: [0.7, 1], roughness: [0.55, 1], metalness: [0.7, 1],
    }),
    rockPbr: makePbrTexture(rockHeightFn, {
      size: 256, repeat: [2, 2], anisotropy: aniso,
      ao: [0.6, 1], roughness: [0.62, 1], metalness: [0, 0],
    }),
    lavaPbr: makePbrTexture(lavaHeightFn, {
      size: 256, repeat: [3, 3], anisotropy: aniso,
      ao: [1, 1], roughness: [0.55, 1], metalness: [0, 0],
    }),
  };

  return cache;
}
