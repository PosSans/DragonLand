import * as THREE from 'three';
import { clamp, lerp } from './noise.js';
import { getProceduralTextures } from './textures.js';

const TAU = Math.PI * 2;

/**
 * Add a simple subsurface scattering term to a standard material.
 * Light that arrives behind the surface passes through it and glows in the
 * scatter color. Thin parts (fins, mane) get more scatter than thick parts.
 */
function addSubsurfaceScattering(material, { color, strength, power = 3, distortion = 0.4, wrap = 0.15 }) {
  const uniforms = {
    uSssColor: { value: new THREE.Color(color) },
    uSssStrength: { value: strength },
    uSssPower: { value: power },
    uSssDistortion: { value: distortion },
    uSssWrap: { value: wrap },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uSssColor;
uniform float uSssStrength;
uniform float uSssPower;
uniform float uSssDistortion;
uniform float uSssWrap;`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
{
  vec3 sssScatter = vec3( 0.0 );
  #if NUM_DIR_LIGHTS > 0
  for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
    vec3 sssL = directionalLights[ i ].direction;
    // Bend the light direction toward the surface normal, like light diffusing through a thick medium.
    vec3 sssH = normalize( sssL + normal * uSssDistortion );
    float sssThrough = pow( saturate( dot( geometryViewDir, - sssH ) ), uSssPower );
    // Only light that comes from behind the surface passes through it.
    float sssBack = saturate( - dot( sssL, normal ) + uSssWrap );
    sssScatter += directionalLights[ i ].color * sssThrough * sssBack;
  }
  #endif
  reflectedLight.directDiffuse += sssScatter * uSssColor * uSssStrength;
}`,
      );
  };
  material.userData.sss = uniforms;
  return material;
}

function sphereGeometry(detail = 12) {
  return new THREE.SphereGeometry(1, detail, Math.max(8, Math.round(detail * 0.75)));
}

function addMesh(parent, geometry, material, { pos, rot, scale, castShadow = true } = {}) {
  const mesh = new THREE.Mesh(geometry, material);
  if (pos) mesh.position.set(pos[0], pos[1], pos[2]);
  if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
  if (scale) mesh.scale.set(scale[0], scale[1], scale[2]);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  parent.add(mesh);
  return mesh;
}

/** Uniform Catmull-Rom sampling of control points (any dimension). */
function crSample(points, samples) {
  const n = points.length;
  const out = [];
  for (let s = 0; s < samples; s++) {
    const u = n === 1 ? 0 : (s / (samples - 1)) * (n - 1);
    const i = Math.min(Math.floor(u), n - 2);
    const f = u - i;
    const p0 = points[Math.max(i - 1, 0)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(i + 2, n - 1)];
    const v = new Array(p1.length);
    for (let k = 0; k < p1.length; k++) {
      const a = p0[k], b = p1[k], c = p2[k], d = p3[k];
      v[k] = 0.5 * (2 * b + (-a + c) * f + (2 * a - 5 * b + 4 * c - d) * f * f + (-a + 3 * b - 3 * c + d) * f * f * f);
    }
    out.push(v);
  }
  return out;
}

/** A static tapered tube along a smooth curve. ctrl = [x, y, z, radius]. */
function sweptTube(ctrl, radial, segs, material) {
  const curvePts = ctrl.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
  const curve = new THREE.CatmullRomCurve3(curvePts, false, 'centripetal');
  const frames = curve.computeFrenetFrames(segs, false);
  const pts = curve.getSpacedPoints(segs);
  const pos = new Float32Array((segs + 1) * radial * 3);
  const idx = [];
  for (let i = 0; i <= segs; i++) {
    const u = (i / segs) * (ctrl.length - 1);
    const k = Math.min(Math.floor(u), ctrl.length - 2);
    const f = u - k;
    const r0 = ctrl[k][3] ?? 0.05;
    const r1 = ctrl[k + 1][3] ?? 0.05;
    const r = Math.max(0.004, r0 + (r1 - r0) * f);
    const N = frames.normals[i], B = frames.binormals[i], C = pts[i];
    for (let j = 0; j < radial; j++) {
      const a = (j / radial) * TAU;
      const cx = Math.cos(a) * r, sx = Math.sin(a) * r;
      const o = (i * radial + j) * 3;
      pos[o] = C.x + N.x * cx + B.x * sx;
      pos[o + 1] = C.y + N.y * cx + B.y * sx;
      pos[o + 2] = C.z + N.z * cx + B.z * sx;
    }
  }
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * radial + j;
      const b = i * radial + ((j + 1) % radial);
      const c = a + radial;
      const d = b + radial;
      idx.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.castShadow = true;
  return mesh;
}

// ---- Spine of the serpentine body: head base (t = 0) to tail tip (t = 1).
// Each control point: x, y, z, sideways radius, vertical radius.
const SPINE = [
  [0, 1.24, -2.02, 0.30, 0.33],
  [0, 1.08, -1.68, 0.34, 0.38],
  [0, 0.76, -1.36, 0.42, 0.48],
  [0, 0.36, -1.06, 0.58, 0.64],
  [0, 0.02, -0.72, 0.70, 0.72],
  [0, -0.02, -0.05, 0.66, 0.68],
  [0, -0.03, 0.62, 0.58, 0.60],
  [0, -0.01, 1.25, 0.50, 0.52],
  [0, 0.05, 1.95, 0.40, 0.40],
  [0, 0.12, 2.70, 0.28, 0.27],
  [0, 0.2, 3.40, 0.17, 0.16],
  [0, 0.32, 4.05, 0.08, 0.08],
];
const BODY_N = 46;
const RADIAL = 18;
const SPINE_SAMPLES = crSample(SPINE, BODY_N);
const FIN_T = [0.1, 0.18, 0.27, 0.36, 0.46, 0.56, 0.66, 0.76, 0.86, 0.94];

const _up = new THREE.Vector3();
const _side = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _yAxis = new THREE.Vector3();
const _zAxis = new THREE.Vector3();
const _basis = new THREE.Matrix4();

function buildBodyGeometry() {
  const rx = new Float32Array(BODY_N);
  const ry = new Float32Array(BODY_N);
  const vcount = BODY_N * (RADIAL + 1);
  const positions = new Float32Array(vcount * 3);
  const colors = new Float32Array(vcount * 3);
  const uvs = new Float32Array(vcount * 2);
  const indices = [];
  let arc = 0;
  for (let i = 0; i < BODY_N; i++) {
    const s = SPINE_SAMPLES[i];
    rx[i] = s[3];
    ry[i] = s[4];
    if (i > 0) {
      const p = SPINE_SAMPLES[i - 1];
      arc += Math.hypot(s[0] - p[0], s[1] - p[1], s[2] - p[2]);
    }
    for (let j = 0; j <= RADIAL; j++) {
      const k = i * (RADIAL + 1) + j;
      const a = (j / RADIAL) * TAU;
      uvs[k * 2] = (j / RADIAL) * 3;
      uvs[k * 2 + 1] = arc * 0.42;
      // Amber belly plate on the underside, jade skin elsewhere.
      const belly = clamp((-Math.sin(a) - 0.55) / 0.25, 0, 1);
      colors[k * 3] = 1 + belly * 0.95;
      colors[k * 3 + 1] = 1 + belly * 0.5;
      colors[k * 3 + 2] = 1 + belly * 0.05;
    }
  }
  for (let i = 0; i < BODY_N - 1; i++) {
    for (let j = 0; j < RADIAL; j++) {
      const a = i * (RADIAL + 1) + j;
      const b = a + 1;
      const c = a + (RADIAL + 1);
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return { geo, rx, ry };
}

/** Move the body mesh to the current wave shape. */
function deformBody(dragon, boosting) {
  const { bodyGeo, bodyRx: rx, bodyRy: ry, bodyC: C, phase } = dragon;
  const pos = bodyGeo.attributes.position.array;
  const boost = boosting ? 0.85 : 1;
  for (let i = 0; i < BODY_N; i++) {
    const rest = SPINE_SAMPLES[i];
    const t = i / (BODY_N - 1);
    const amp = (0.12 * t + 0.78 * t * t) * boost;
    const w = phase * 0.9 - t * 6.6;
    C[i * 3] = rest[0] + amp * Math.sin(w);
    C[i * 3 + 1] = rest[1] + amp * 0.28 * Math.sin(w + 1.1) + Math.sin(phase * 0.45) * 0.05 * t;
    C[i * 3 + 2] = rest[2];
  }
  for (let i = 0; i < BODY_N; i++) {
    const i0 = Math.max(i - 1, 0);
    const i1 = Math.min(i + 1, BODY_N - 1);
    let tx = C[i1 * 3] - C[i0 * 3];
    let ty = C[i1 * 3 + 1] - C[i0 * 3 + 1];
    let tz = C[i1 * 3 + 2] - C[i0 * 3 + 2];
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    // Up vector in the YZ plane, perpendicular to the tangent (spine runs head -> tail).
    let uy = tz, uz = -ty;
    const ul = Math.hypot(uy, uz) || 1;
    uy /= ul; uz /= ul;
    // Side vector = up x tangent.
    const sx = -uz * ty + uy * tz;
    const sy = uz * tx;
    const sz = -uy * tx;
    const cx = C[i * 3], cy = C[i * 3 + 1], cz = C[i * 3 + 2];
    for (let j = 0; j <= RADIAL; j++) {
      const a = (j / RADIAL) * TAU;
      const ca = Math.cos(a) * rx[i];
      const sa = Math.sin(a) * ry[i];
      const k = (i * (RADIAL + 1) + j) * 3;
      pos[k] = cx + sx * ca;
      pos[k + 1] = cy + sy * ca + uy * sa;
      pos[k + 2] = cz + sz * ca + uz * sa;
    }
  }
  bodyGeo.attributes.position.needsUpdate = true;
  bodyGeo.computeVertexNormals();
}

/** Place a marker (fin) on the back at spine parameter t. */
function placeOnBack(dragon, t, obj, backTilt, lift = 0.86) {
  const C = dragon.bodyC;
  const fi = clamp(t, 0, 1) * (BODY_N - 1);
  const i0 = Math.min(Math.floor(fi), BODY_N - 2);
  const f = fi - i0;
  const i1 = i0 + 1;
  const a = Math.max(i0 - 1, 0);
  const b = Math.min(i1 + 1, BODY_N - 1);
  _tan.set(C[b * 3] - C[a * 3], C[b * 3 + 1] - C[a * 3 + 1], C[b * 3 + 2] - C[a * 3 + 2]).normalize();
  _up.set(0, _tan.z, -_tan.y).normalize();
  _side.crossVectors(_up, _tan).normalize();
  const px = lerp(C[i0 * 3], C[i1 * 3], f);
  const py = lerp(C[i0 * 3 + 1], C[i1 * 3 + 1], f);
  const pz = lerp(C[i0 * 3 + 2], C[i1 * 3 + 2], f);
  const ry = lerp(dragon.bodyRy[i0], dragon.bodyRy[i1], f);
  obj.position.set(px + _up.x * ry * lift, py + _up.y * ry * lift, pz + _up.z * ry * lift);
  _yAxis.copy(_up).addScaledVector(_tan, backTilt).normalize();
  _zAxis.crossVectors(_side, _yAxis).normalize();
  _basis.makeBasis(_side, _yAxis, _zAxis);
  obj.quaternion.setFromRotationMatrix(_basis);
}

export function createDragon() {
  const group = new THREE.Group();
  group.rotation.order = 'YXZ';
  const textures = getProceduralTextures();

  // ---- Materials (jade skin, gold horns, vermilion mane, ivory teeth and claws)
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x2f8f62,
    emissive: 0x06291b,
    emissiveIntensity: 0.5,
    vertexColors: true,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(1.0, 1.0),
    roughnessMap: textures.scalePbr,
    metalnessMap: textures.scalePbr,
    roughness: 0.5,
    metalness: 0.2,
  });
  const skinMat = new THREE.MeshStandardMaterial({
    color: 0x2f8f62,
    emissive: 0x06291b,
    emissiveIntensity: 0.5,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughnessMap: textures.scalePbr,
    metalnessMap: textures.scalePbr,
    roughness: 0.5,
    metalness: 0.2,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    color: 0x164a33,
    emissive: 0x03160e,
    emissiveIntensity: 0.5,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughness: 0.58,
    metalness: 0.2,
  });
  const jawMat = new THREE.MeshStandardMaterial({
    color: 0xd39a55,
    emissive: 0x3a1e07,
    emissiveIntensity: 0.4,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughness: 0.58,
    metalness: 0.12,
  });
  const hornMat = new THREE.MeshStandardMaterial({
    color: 0xd9a13a,
    emissive: 0x2a1703,
    emissiveIntensity: 0.35,
    normalMap: textures.hornNormal,
    normalScale: new THREE.Vector2(0.6, 0.6),
    roughnessMap: textures.hornPbr,
    metalnessMap: textures.hornPbr,
    roughness: 0.35,
    metalness: 0.65,
  });
  const maneMat = new THREE.MeshStandardMaterial({
    color: 0xc63a18,
    emissive: 0x4a1004,
    emissiveIntensity: 0.65,
    normalMap: textures.membraneNormal,
    normalScale: new THREE.Vector2(0.8, 0.8),
    roughness: 0.55,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const ivoryMat = new THREE.MeshStandardMaterial({
    color: 0xe9dbb6,
    emissive: 0x2e2412,
    emissiveIntensity: 0.25,
    normalMap: textures.hornNormal,
    normalScale: new THREE.Vector2(0.6, 0.6),
    roughness: 0.4,
    metalness: 0.08,
  });
  addSubsurfaceScattering(bodyMat, { color: 0x4fe0a0, strength: 0.28, power: 3.2, distortion: 0.4, wrap: 0.15 });
  addSubsurfaceScattering(skinMat, { color: 0x4fe0a0, strength: 0.28, power: 3.2, distortion: 0.4, wrap: 0.15 });
  addSubsurfaceScattering(darkMat, { color: 0x3fd090, strength: 0.2, power: 3.5, distortion: 0.4, wrap: 0.12 });
  addSubsurfaceScattering(jawMat, { color: 0xffa040, strength: 0.35, power: 3.0, distortion: 0.4, wrap: 0.18 });
  addSubsurfaceScattering(hornMat, { color: 0xffc98a, strength: 0.25, power: 3.0, distortion: 0.35, wrap: 0.15 });
  addSubsurfaceScattering(ivoryMat, { color: 0xffe0b0, strength: 0.2, power: 3.0, distortion: 0.35, wrap: 0.12 });
  addSubsurfaceScattering(maneMat, { color: 0xff5a1e, strength: 0.85, power: 2.6, distortion: 0.5, wrap: 0.25 });

  const eyeMat = new THREE.MeshStandardMaterial({
    color: 0xffe29a,
    emissive: 0xff9a1e,
    emissiveIntensity: 3.2,
    roughness: 0.2,
  });
  const throatMat = new THREE.MeshBasicMaterial({
    color: 0xff8a2e,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const sphere = sphereGeometry(14);
  const smallSphere = sphereGeometry(10);

  // ----------------------------------------------------------------- Body
  const { geo: bodyGeo, rx: bodyRx, ry: bodyRy } = buildBodyGeometry();
  const bodyC = new Float32Array(BODY_N * 3);
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  body.castShadow = true;
  body.frustumCulled = false;
  group.add(body);

  // Dorsal fins along the spine.
  const finGeo = new THREE.ConeGeometry(0.15, 0.44, 5);
  finGeo.scale(0.35, 1, 1);
  finGeo.translate(0, 0.2, 0);
  const fins = FIN_T.map((t) => {
    const fin = new THREE.Mesh(finGeo, maneMat);
    fin.castShadow = true;
    group.add(fin);
    return { t, fin };
  });

  // Tail fin fan.
  const tailFinGeo = new THREE.ConeGeometry(0.55, 1.15, 4);
  tailFinGeo.rotateX(Math.PI / 2);
  tailFinGeo.scale(1.5, 0.2, 1);
  tailFinGeo.translate(0, 0, 0.42);
  const tailFin = new THREE.Mesh(tailFinGeo, maneMat);
  tailFin.castShadow = true;
  group.add(tailFin);

  // ----------------------------------------------------------------- Head
  const head = new THREE.Group();
  head.position.set(0, 1.28, -2.15);
  group.add(head);

  addMesh(head, sphere, skinMat, { pos: [0, 0.06, -0.45], scale: [0.56, 0.5, 0.62] });
  addMesh(head, sphere, skinMat, { pos: [0, -0.02, -1.02], scale: [0.42, 0.32, 0.55] });
  addMesh(head, smallSphere, skinMat, { pos: [0, 0.02, -1.45], scale: [0.3, 0.22, 0.26] });
  addMesh(head, smallSphere, skinMat, { pos: [0, 0.34, -0.62], scale: [0.32, 0.22, 0.36] });
  const dragonWhiskers = [];
  for (const side of [-1, 1]) {
    addMesh(head, smallSphere, skinMat, { pos: [side * 0.36, -0.04, -0.72], scale: [0.22, 0.26, 0.3] });
    addMesh(head, new THREE.BoxGeometry(0.34, 0.1, 0.3), darkMat, {
      pos: [side * 0.28, 0.3, -0.86],
      rot: [0.12, side * 0.15, side * -0.28],
    });
    // Eyes with dark slit pupils.
    addMesh(head, smallSphere, eyeMat, { pos: [side * 0.37, 0.14, -0.86], scale: [0.09, 0.09, 0.1], castShadow: false });
    addMesh(head, smallSphere, darkMat, { pos: [side * 0.435, 0.14, -0.9], scale: [0.022, 0.06, 0.035], castShadow: false });
    // Nostrils.
    addMesh(head, smallSphere, darkMat, { pos: [side * 0.12, 0.1, -1.62], scale: [0.055, 0.04, 0.06] });
    // Gold antlers with branches.
    head.add(sweptTube([
      [side * 0.26, 0.4, -0.35, 0.085],
      [side * 0.42, 0.72, -0.1, 0.07],
      [side * 0.5, 1.0, 0.38, 0.05],
      [side * 0.46, 1.16, 0.8, 0.015],
    ], 7, 16, hornMat));
    head.add(sweptTube([
      [side * 0.36, 0.62, -0.05, 0.05],
      [side * 0.56, 0.8, 0.25, 0.04],
      [side * 0.68, 1.02, 0.5, 0.012],
    ], 6, 10, hornMat));
    head.add(sweptTube([
      [side * 0.4, 0.66, -0.18, 0.045],
      [side * 0.62, 0.82, -0.05, 0.03],
      [side * 0.78, 0.96, 0.08, 0.012],
    ], 6, 10, hornMat));
    // Small side horns.
    head.add(sweptTube([
      [side * 0.45, 0.18, -0.3, 0.06],
      [side * 0.62, 0.22, 0.15, 0.045],
      [side * 0.7, 0.3, 0.5, 0.012],
    ], 6, 10, hornMat));
    // Vermilion cheek fins.
    addMesh(head, new THREE.ConeGeometry(0.16, 0.55, 4), maneMat, {
      pos: [side * 0.5, -0.02, -0.32],
      rot: [1.35, side * 0.6, 0],
      scale: [0.6, 1, 1],
    });
    // Upper teeth.
    for (const [fx, fl, fs] of [[0.24, 1.22, 0.24], [0.3, 1.02, 0.17], [0.3, 0.82, 0.16]]) {
      addMesh(head, new THREE.ConeGeometry(0.05, fs, 5), ivoryMat, {
        pos: [side * fx, -0.25, -fl],
        rot: [Math.PI, 0, 0],
      });
    }
    // Whiskers: long gold feelers that sway.
    const whisker = new THREE.Group();
    whisker.position.set(side * 0.3, -0.04, -1.38);
    whisker.add(sweptTube([
      [0, 0, 0, 0.05],
      [side * 0.3, -0.12, -0.05, 0.045],
      [side * 0.62, 0.02, 0.2, 0.04],
      [side * 0.85, 0.3, 0.65, 0.03],
      [side * 0.9, 0.5, 1.15, 0.012],
    ], 6, 16, hornMat));
    head.add(whisker);
    dragonWhiskers.push({ pivot: whisker, side });
  }

  // Vermilion mane flowing back from the skull.
  for (const side of [-1, 1]) {
    head.add(sweptTube([
      [side * 0.3, 0.3, -0.15, 0.12],
      [side * 0.5, 0.45, 0.35, 0.1],
      [side * 0.62, 0.55, 0.85, 0.05],
      [side * 0.55, 0.6, 1.25, 0.012],
    ], 7, 14, maneMat));
    head.add(sweptTube([
      [side * 0.42, 0.05, -0.12, 0.11],
      [side * 0.66, 0.08, 0.4, 0.09],
      [side * 0.8, 0.18, 0.92, 0.045],
      [side * 0.72, 0.3, 1.3, 0.012],
    ], 7, 14, maneMat));
    head.add(sweptTube([
      [side * 0.25, -0.18, -0.15, 0.1],
      [side * 0.42, -0.28, 0.3, 0.08],
      [side * 0.5, -0.22, 0.8, 0.04],
      [side * 0.44, -0.05, 1.15, 0.012],
    ], 7, 14, maneMat));
  }
  head.add(sweptTube([
    [0, 0.45, -0.2, 0.1],
    [0, 0.7, 0.28, 0.08],
    [0, 0.86, 0.8, 0.04],
    [0, 0.8, 1.25, 0.012],
  ], 7, 14, maneMat));
  head.add(sweptTube([
    [0, 0.12, -0.1, 0.1],
    [0, 0.2, 0.5, 0.08],
    [0, 0.3, 1.0, 0.04],
    [0, 0.24, 1.4, 0.012],
  ], 7, 14, maneMat));

  // Lower jaw pivots open when the dragon breathes fire.
  const jaw = new THREE.Group();
  jaw.position.set(0, -0.26, -0.5);
  head.add(jaw);
  addMesh(jaw, sphere, jawMat, { pos: [0, -0.04, -0.5], scale: [0.35, 0.14, 0.6] });
  addMesh(jaw, smallSphere, jawMat, { pos: [0, -0.06, -0.98], scale: [0.24, 0.11, 0.2] });
  for (const side of [-1, 1]) {
    for (const [fx, fl, fs] of [[0.24, 0.72, 0.2], [0.2, 0.42, 0.15]]) {
      addMesh(jaw, new THREE.ConeGeometry(0.045, fs, 5), ivoryMat, {
        pos: [side * fx, 0.08, -fl],
      });
    }
  }

  const throat = new THREE.Mesh(smallSphere, throatMat);
  throat.position.set(0, -0.2, -1.05);
  throat.scale.set(0.2, 0.15, 0.42);
  head.add(throat);

  const mouth = new THREE.Object3D();
  mouth.position.set(0, -0.26, -1.7);
  head.add(mouth);

  const flameLight = new THREE.PointLight(0xff7a24, 0, 38, 1.9);
  flameLight.position.set(0, -0.1, -1.85);
  head.add(flameLight);

  // ----------------------------------------------------------------- Legs
  const clawGeo = new THREE.ConeGeometry(0.07, 0.34, 5);
  clawGeo.rotateX(-Math.PI / 2);
  const legs = [];
  for (const side of [-1, 1]) {
    for (const [legZ, legScale, legOff] of [[-0.78, 0.92, 0], [1.22, 1.08, 1.4]]) {
      const leg = new THREE.Group();
      leg.position.set(side * 0.52, -0.2, legZ);
      leg.scale.setScalar(legScale);
      addMesh(leg, smallSphere, skinMat, { pos: [side * 0.1, 0.05, 0], scale: [0.34, 0.46, 0.44] });
      addMesh(leg, smallSphere, skinMat, { pos: [side * 0.34, -0.2, 0.02], scale: [0.24, 0.38, 0.28], rot: [0, 0, side * 0.55] });
      leg.add(sweptTube([
        [side * 0.5, -0.4, 0.06, 0.17],
        [side * 0.56, -0.62, -0.08, 0.14],
        [side * 0.56, -0.82, -0.26, 0.13],
      ], 8, 10, skinMat));
      addMesh(leg, smallSphere, skinMat, { pos: [side * 0.56, -0.86, -0.36], scale: [0.22, 0.13, 0.3] });
      for (const c of [-1, 0, 1]) {
        addMesh(leg, clawGeo, ivoryMat, {
          pos: [side * 0.56 + c * 0.11, -0.92, -0.64 + Math.abs(c) * 0.04],
          rot: [0.5, c * 0.22, 0],
          scale: [0.9, 0.9, 0.9],
        });
      }
      group.add(leg);
      legs.push({ group: leg, offset: legOff + (side > 0 ? 0.7 : 0) });
    }
  }

  // ----------------------------------------------------------------- Setup
  const dragon = {
    group,
    bodyGeo,
    bodyRx,
    bodyRy,
    bodyC,
    head,
    jaw,
    mouth,
    fins,
    tailFin,
    whiskers: dragonWhiskers,
    legs,
    flameLight,
    throatMat,
    eyeMat,
    phase: 0,
    jawOpen: 0,
  };

  updateDragon(dragon, { dt: 0.016, time: 0, climb: 0, turn: 0, speedRatio: 0.4, boosting: false, firing: false });
  return dragon;
}

/**
 * Animate the Chinese dragon: serpentine body wave, dorsal fins, tail fin,
 * head, jaw, whiskers and legs. All motion is local to the dragon root.
 */
export function updateDragon(dragon, { dt, time, climb = 0, turn = 0, speedRatio = 0.5, boosting = false, firing = false }) {
  dragon.phase += dt * (boosting ? 4.6 : 5.6 + climb * 1.2);
  const phase = dragon.phase;

  deformBody(dragon, boosting);

  // Head follows the climb and turn a little.
  dragon.head.rotation.x = climb * 0.18 - (firing ? 0.07 : 0) + Math.sin(time * 1.3) * 0.03;
  dragon.head.rotation.y = turn * 0.26 + Math.sin(time * 0.7) * 0.02;
  dragon.head.rotation.z = -turn * 0.08;

  // Jaw opens while spitting fire.
  dragon.jawOpen = lerp(dragon.jawOpen, firing ? 1 : 0, 1 - Math.exp(-14 * dt));
  dragon.jaw.rotation.x = -dragon.jawOpen * 0.32;

  dragon.flameLight.intensity = lerp(dragon.flameLight.intensity, firing ? 340 : 0, 1 - Math.exp(-11 * dt));
  dragon.throatMat.opacity = lerp(dragon.throatMat.opacity, firing ? 0.95 : 0, 1 - Math.exp(-11 * dt));
  dragon.eyeMat.emissiveIntensity = 2.9 + (firing ? 1.7 : 0) + Math.sin(time * 5) * 0.25;

  // Dorsal fins ride on the back.
  for (const { t, fin } of dragon.fins) {
    placeOnBack(dragon, t, fin, 0.6);
  }

  // Tail fin trails the tail tip.
  placeOnBack(dragon, 0.985, dragon.tailFin, 0.15, 0.2);
  dragon.tailFin.rotateY(Math.sin(time * 2.35 - 3.5) * 0.35);

  // Whiskers sway.
  for (const { pivot, side } of dragon.whiskers) {
    pivot.rotation.x = Math.sin(time * 2.1 + side * 0.7) * 0.08;
    pivot.rotation.z = side * Math.sin(time * 1.6) * 0.05;
  }

  // Legs paddle slowly in the air.
  for (const leg of dragon.legs) {
    leg.group.rotation.x = Math.sin(phase * 0.9 + leg.offset) * 0.12;
  }
}
