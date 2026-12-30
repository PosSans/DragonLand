import * as THREE from 'three';
import { clamp, lerp, smoothstep } from './noise.js';
import { getProceduralTextures } from './textures.js';

const Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Add a simple subsurface scattering term to a standard material.
 * Light that arrives behind the surface passes through it and glows in the
 * scatter color. Thin parts (wings, fins) get more scatter than thick parts.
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

function addBone(parent, a, b, radius, material, segments = 6) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const length = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius * 0.78, length, segments, 1);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(Y_AXIS, dir.normalize());
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

function addJoint(parent, point, radius, material) {
  const mesh = new THREE.Mesh(sphereGeometry(8), material);
  mesh.position.copy(point);
  mesh.scale.setScalar(radius);
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

function buildWing(side, membraneMat, boneMat, clawMat) {
  const wing = new THREE.Group();
  wing.position.set(side * 0.6, 0.44, -0.58);

  // All coordinates are laid out for a wing stretching toward +X and then mirrored.
  const raw = {
    A: [0, 0, 0],
    B: [2.35, 0.58, 0.06],
    C: [4.62, 0.4, 0.3],
    D: [6.25, -0.3, 2.8],
    E: [4.85, -0.34, 3.4],
    F: [2.9, -0.22, 3.08],
    G: [0.08, -0.03, 1.5],
  };
  const p = (name) => new THREE.Vector3(raw[name][0] * side, raw[name][1], raw[name][2]);

  // Bat-like membrane, built from five triangles.
  const faces = [
    ['A', 'B', 'G'],
    ['B', 'F', 'G'],
    ['B', 'C', 'F'],
    ['C', 'E', 'F'],
    ['C', 'D', 'E'],
  ];
  const positions = [];
  for (const face of faces) {
    for (const name of face) {
      const v = p(name);
      positions.push(v.x, v.y, v.z);
    }
  }
  const membraneGeo = new THREE.BufferGeometry();
  membraneGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  membraneGeo.computeVertexNormals();
  const membrane = new THREE.Mesh(membraneGeo, membraneMat);
  membrane.castShadow = true;
  wing.add(membrane);

  // Arm and finger bones.
  const bones = [
    ['A', 'B', 0.15],
    ['B', 'C', 0.115],
    ['C', 'D', 0.075],
    ['C', 'E', 0.068],
    ['C', 'F', 0.062],
    ['B', 'G', 0.06],
    ['A', 'G', 0.065],
  ];
  for (const [from, to, radius] of bones) {
    addBone(wing, p(from), p(to), radius, boneMat);
  }
  addJoint(wing, p('A'), 0.22, boneMat);
  addJoint(wing, p('B'), 0.2, boneMat);
  addJoint(wing, p('C'), 0.16, boneMat);

  // Thumb claw at the wrist.
  const wrist = p('C');
  const thumbTip = wrist.clone().add(new THREE.Vector3(side * 0.45, 0.55, -0.7));
  addBone(wing, wrist, thumbTip, 0.1, clawMat, 5);

  // A few slim finger ridges on the membrane.
  const ridgeMat = boneMat.clone();
  ridgeMat.color.set(0x8f3a1c);
  // Clones do not copy shader hooks, so add the scatter term again.
  addSubsurfaceScattering(ridgeMat, { color: 0xff4a1a, strength: 0.32, power: 3.2, distortion: 0.4, wrap: 0.15 });
  addBone(wing, p('C'), p('D').lerp(p('F'), 0.45), 0.035, ridgeMat, 4);
  addBone(wing, p('G').lerp(p('B'), 0.5), p('F').lerp(p('E'), 0.5), 0.03, ridgeMat, 4);

  return wing;
}

export function createDragon() {
  const group = new THREE.Group();
  group.rotation.order = 'YXZ';
  const textures = getProceduralTextures();

  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0xa52817,
    emissive: 0x360803,
    emissiveIntensity: 0.55,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.85, 0.85),
    aoMap: textures.scalePbr,
    roughnessMap: textures.scalePbr,
    metalnessMap: textures.scalePbr,
    roughness: 0.52,
    metalness: 0.22,
    flatShading: true,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    color: 0x51150f,
    emissive: 0x1c0302,
    emissiveIntensity: 0.45,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    aoMap: textures.scalePbr,
    roughnessMap: textures.scalePbr,
    metalnessMap: textures.scalePbr,
    roughness: 0.6,
    metalness: 0.2,
    flatShading: true,
  });
  const bellyMat = new THREE.MeshStandardMaterial({
    color: 0xe0a04a,
    emissive: 0x4a2206,
    emissiveIntensity: 0.35,
    normalMap: textures.scaleNormal,
    normalScale: new THREE.Vector2(0.7, 0.7),
    aoMap: textures.scalePbr,
    roughnessMap: textures.scalePbr,
    metalnessMap: textures.scalePbr,
    roughness: 0.6,
    metalness: 0.12,
    flatShading: true,
  });
  const hornMat = new THREE.MeshStandardMaterial({
    color: 0xf2d6a2,
    emissive: 0x3a2410,
    emissiveIntensity: 0.25,
    normalMap: textures.hornNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
    aoMap: textures.hornPbr,
    roughnessMap: textures.hornPbr,
    metalnessMap: textures.hornPbr,
    roughness: 0.48,
    metalness: 0.1,
    flatShading: true,
  });
  const spikeMat = new THREE.MeshStandardMaterial({
    color: 0xe9b56b,
    emissive: 0x422008,
    emissiveIntensity: 0.3,
    normalMap: textures.hornNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
    aoMap: textures.hornPbr,
    roughnessMap: textures.hornPbr,
    metalnessMap: textures.hornPbr,
    roughness: 0.5,
    metalness: 0.1,
    flatShading: true,
  });
  const membraneMat = new THREE.MeshStandardMaterial({
    color: 0xd95622,
    emissive: 0x641b06,
    emissiveIntensity: 0.7,
    normalMap: textures.membraneNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    aoMap: textures.membranePbr,
    roughnessMap: textures.membranePbr,
    roughness: 0.62,
    metalness: 0.05,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.94,
    flatShading: true,
  });
  // Subsurface scattering: wings and fins are thin and glow strongly when
  // back-lit by the sun; the thick body only glows a little.
  addSubsurfaceScattering(bodyMat, { color: 0xff4a1a, strength: 0.32, power: 3.2, distortion: 0.4, wrap: 0.15 });
  addSubsurfaceScattering(darkMat, { color: 0xff3a14, strength: 0.22, power: 3.5, distortion: 0.4, wrap: 0.12 });
  addSubsurfaceScattering(bellyMat, { color: 0xff8a34, strength: 0.38, power: 3.0, distortion: 0.4, wrap: 0.18 });
  addSubsurfaceScattering(hornMat, { color: 0xffc98a, strength: 0.26, power: 3.0, distortion: 0.35, wrap: 0.15 });
  addSubsurfaceScattering(spikeMat, { color: 0xffb066, strength: 0.26, power: 3.0, distortion: 0.35, wrap: 0.15 });
  addSubsurfaceScattering(membraneMat, { color: 0xff5a1e, strength: 0.9, power: 2.6, distortion: 0.5, wrap: 0.25 });

  const eyeMat = new THREE.MeshStandardMaterial({
    color: 0xffe29a,
    emissive: 0xffae2b,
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
  const bodyGeo = new THREE.CapsuleGeometry(0.76, 2.05, 6, 16);
  bodyGeo.scale(1.08, 1, 0.9);
  bodyGeo.rotateX(Math.PI / 2);
  addMesh(group, bodyGeo, bodyMat, { pos: [0, 0, 0.12] });

  const bellyGeo = new THREE.CapsuleGeometry(0.6, 1.5, 5, 12);
  bellyGeo.scale(1, 1, 0.56);
  bellyGeo.rotateX(Math.PI / 2);
  addMesh(group, bellyGeo, bellyMat, { pos: [0, -0.34, 0.05] });

  // Shoulder bulk and haunches.
  for (const side of [-1, 1]) {
    addMesh(group, smallSphere, bodyMat, { pos: [side * 0.58, 0.12, -0.72], scale: [0.56, 0.58, 0.8] });
    addMesh(group, smallSphere, bodyMat, { pos: [side * 0.56, 0.1, 0.86], scale: [0.54, 0.56, 0.74] });
  }

  // ----------------------------------------------------------------- Neck
  const neckPoints = [];
  for (let i = 0; i < 6; i++) {
    const t = i / 5;
    const y = 0.24 + 0.68 * t + Math.sin(t * Math.PI) * 0.09;
    const z = -1.05 - 1.35 * t;
    const r = 0.62 - 0.18 * t;
    neckPoints.push([y, z, r]);
    addMesh(group, smallSphere, bodyMat, { pos: [0, y, z], scale: [r, r * 0.9, r * 1.32] });
    if (i > 0) {
      addMesh(group, new THREE.ConeGeometry(0.13, 0.38, 5), spikeMat, {
        pos: [0, y + r * 0.82, z + 0.08],
        rot: [0.35, 0, 0],
      });
    }
  }
  const throat = new THREE.Mesh(smallSphere, throatMat);
  throat.position.set(0, 0.42, -1.48);
  throat.scale.set(0.34, 0.3, 0.72);
  group.add(throat);

  // ----------------------------------------------------------------- Head
  const head = new THREE.Group();
  head.position.set(0, 1.02, -2.7);
  group.add(head);

  addMesh(head, sphere, bodyMat, { pos: [0, 0, -0.28], scale: [0.72, 0.6, 0.86] });
  addMesh(head, sphere, bodyMat, { pos: [0, -0.1, -0.98], scale: [0.46, 0.33, 0.72] });
  addMesh(head, smallSphere, bodyMat, { pos: [0, 0.03, -1.52], scale: [0.3, 0.22, 0.26] });
  // Brow ridges.
  for (const side of [-1, 1]) {
    addMesh(head, new THREE.BoxGeometry(0.38, 0.11, 0.32), darkMat, {
      pos: [side * 0.4, 0.28, -0.66],
      rot: [0.12, side * 0.2, side * -0.32],
    });
  }

  // Lower jaw opens when breathing fire.
  const jaw = addMesh(head, sphere, bellyMat, { pos: [0, -0.35, -0.95], scale: [0.4, 0.17, 0.64] });
  jaw.rotation.order = 'YXZ';
  // Lower fangs.
  for (const [fx, fz, size] of [
    [-0.27, -1.22, 0.24],
    [0.27, -1.22, 0.24],
    [-0.3, -0.88, 0.17],
    [0.3, -0.88, 0.17],
  ]) {
    addMesh(head, new THREE.ConeGeometry(0.055, size, 5), hornMat, {
      pos: [fx, -0.23, fz],
      rot: [Math.PI, 0, 0],
    });
  }
  // Upper fangs.
  for (const fx of [-0.3, 0.3]) {
    addMesh(head, new THREE.ConeGeometry(0.06, 0.28, 5), hornMat, {
      pos: [fx, -0.24, -1.12],
      rot: [Math.PI, 0, 0],
    });
  }

  // Eyes, with dark slit pupils.
  for (const side of [-1, 1]) {
    addMesh(head, smallSphere, eyeMat, { pos: [side * 0.46, 0.16, -0.65], scale: [0.1, 0.1, 0.12], castShadow: false });
    addMesh(head, new THREE.BoxGeometry(0.025, 0.15, 0.05), darkMat, {
      pos: [side * 0.555, 0.16, -0.68],
      rot: [0, 0, 0],
      castShadow: false,
    });
  }

  // Horns sweeping back from the skull.
  for (const side of [-1, 1]) {
    addMesh(head, new THREE.ConeGeometry(0.15, 1.3, 6), hornMat, {
      pos: [side * 0.35, 0.56, 0.08],
      rot: [1.05, 0, side * 0.24],
    });
    addMesh(head, new THREE.ConeGeometry(0.1, 0.82, 6), hornMat, {
      pos: [side * 0.53, 0.3, 0.06],
      rot: [1.2, 0, side * 0.52],
    });
    // Cheek spikes.
    addMesh(head, new THREE.ConeGeometry(0.09, 0.55, 5), hornMat, {
      pos: [side * 0.6, -0.12, -0.02],
      rot: [1.3, 0, side * 1.0],
    });
    addMesh(head, new THREE.ConeGeometry(0.07, 0.4, 5), hornMat, {
      pos: [side * 0.62, -0.26, -0.3],
      rot: [1.45, 0, side * 1.15],
    });
  }
  // Crest spike.
  addMesh(head, new THREE.ConeGeometry(0.13, 0.52, 5), spikeMat, {
    pos: [0, 0.58, -0.02],
    rot: [0.5, 0, 0],
  });
  // Small nostril bumps.
  for (const side of [-1, 1]) {
    addMesh(head, smallSphere, darkMat, { pos: [side * 0.14, 0.12, -1.58], scale: [0.06, 0.04, 0.07] });
  }

  const mouth = new THREE.Object3D();
  mouth.position.set(0, -0.2, -1.78);
  head.add(mouth);

  const flameLight = new THREE.PointLight(0xff7a24, 0, 38, 1.9);
  flameLight.position.set(0, -0.05, -1.9);
  head.add(flameLight);

  // ----------------------------------------------------------------- Spine spikes
  const spineData = [
    [-0.95, 0.62, 0.42, 0.15],
    [-0.5, 0.64, 0.55, 0.17],
    [-0.05, 0.66, 0.66, 0.19],
    [0.4, 0.66, 0.7, 0.2],
    [0.85, 0.62, 0.64, 0.185],
    [1.28, 0.56, 0.56, 0.17],
    [1.65, 0.48, 0.46, 0.15],
  ];
  for (const [z, y, height, radius] of spineData) {
    addMesh(group, new THREE.ConeGeometry(radius, height, 5), spikeMat, {
      pos: [0, y + height * 0.42, z],
      rot: [0.22, 0, 0],
    });
  }

  // ----------------------------------------------------------------- Legs
  const clawGeo = new THREE.ConeGeometry(0.075, 0.42, 5);
  clawGeo.rotateX(-Math.PI / 2);
  const shinGeo = new THREE.CapsuleGeometry(0.16, 0.55, 4, 8);
  for (const side of [-1, 1]) {
    for (const [legZ, scale] of [
      [-0.62, 0.9],
      [0.82, 1.08],
    ]) {
      const x = side * 0.64;
      addMesh(group, smallSphere, bodyMat, {
        pos: [x, -0.3, legZ],
        scale: [0.33 * scale, 0.43 * scale, 0.52 * scale],
        rot: [0.22, 0, 0],
      });
      addMesh(group, shinGeo, bodyMat, {
        pos: [x + side * 0.05 * scale, -0.5, legZ - 0.28 * scale],
        rot: [1.22, 0, 0],
        scale: [scale, scale, scale],
      });
      addMesh(group, smallSphere, darkMat, {
        pos: [x + side * 0.06 * scale, -0.6, legZ - 0.62 * scale],
        scale: [0.23 * scale, 0.15 * scale, 0.3 * scale],
      });
      for (let c = -1; c <= 1; c++) {
        addMesh(group, clawGeo, hornMat, {
          pos: [x + side * 0.06 * scale + c * 0.12 * scale, -0.63, legZ - 0.94 * scale],
          scale: [scale, scale, scale],
          rot: [0.05, c * 0.16, 0],
        });
      }
    }
  }

  // ----------------------------------------------------------------- Wings
  const leftWing = buildWing(-1, membraneMat, bodyMat, hornMat);
  const rightWing = buildWing(1, membraneMat, bodyMat, hornMat);
  group.add(leftWing, rightWing);

  // ----------------------------------------------------------------- Tail
  const tailNodes = [];
  const tailCount = 11;
  const tailStartZ = 1.55;
  const tailLength = 4.75;
  const tailSpikeGeo = new THREE.ConeGeometry(0.14, 0.42, 5);
  for (let i = 0; i < tailCount; i++) {
    const t = i / (tailCount - 1);
    const radius = lerp(0.52, 0.11, t);
    const pivot = new THREE.Group();
    pivot.rotation.order = 'YXZ';
    addMesh(pivot, smallSphere, bodyMat, { scale: [radius * 1.04, radius * 0.82, radius * 1.55] });
    if (i < tailCount - 1) {
      const spike = addMesh(pivot, tailSpikeGeo, spikeMat, {
        pos: [0, radius * 0.82 + 0.15, 0.02],
        rot: [0.2, 0, 0],
      });
      spike.scale.setScalar(0.55 + 0.45 * (1 - t));
    }
    group.add(pivot);
    tailNodes.push({ pivot, t });
  }
  const finGeo = new THREE.ConeGeometry(0.6, 1.15, 4);
  finGeo.rotateX(Math.PI / 2);
  finGeo.scale(1.4, 0.22, 1.0);
  const tailFin = addMesh(group, finGeo, membraneMat, { castShadow: true });

  // ----------------------------------------------------------------- Setup
  group.traverse((obj) => {
    if (obj.isMesh && obj.material === membraneMat) obj.castShadow = true;
  });

  const dragon = {
    group,
    head,
    jaw,
    mouth,
    leftWing,
    rightWing,
    tailNodes,
    tailFin,
    tailStartZ,
    tailLength,
    flameLight,
    throatMat,
    eyeMat,
    phase: 0,
    jawOpen: 0,
    _lastTurn: 0,
  };

  updateDragon(dragon, { dt: 0.016, time: 0, climb: 0, turn: 0, speedRatio: 0.4, boosting: false, firing: false });
  return dragon;
}

/**
 * Animate wings, jaw, tail and tail fin. All motion is local to the dragon root,
 * except the tail wave which is layered on top of the dragon's bank.
 */
export function updateDragon(dragon, { dt, time, climb = 0, turn = 0, speedRatio = 0.5, boosting = false, firing = false }) {
  dragon.phase += dt * (boosting ? 4.5 : 5.9 + climb * 1.35);
  const phase = dragon.phase;

  const amp = boosting ? 0.19 : lerp(0.41, 0.27, clamp(speedRatio, 0, 1)) - clamp(climb, -1, 1) * 0.045;
  const baseLift = 0.11 + climb * 0.12 + Math.sin(phase) * amp;

  // The inside wing folds slightly during a bank.
  const leftLift = baseLift * (1 - turn * 0.16);
  const rightLift = baseLift * (1 + turn * 0.16);
  dragon.leftWing.rotation.z = -leftLift;
  dragon.rightWing.rotation.z = rightLift;

  const sweep = (boosting ? 0.3 : 0.08) + Math.sin(phase) * 0.045;
  dragon.leftWing.rotation.y = sweep;
  dragon.rightWing.rotation.y = -sweep;
  dragon.leftWing.rotation.x = Math.cos(phase) * 0.055;
  dragon.rightWing.rotation.x = Math.cos(phase) * 0.055;
  dragon.leftWing.position.y = 0.44 + Math.sin(phase + 0.6) * 0.07;
  dragon.rightWing.position.y = 0.44 + Math.sin(phase + 0.6) * 0.07;

  // Head follows the climb and turn a little.
  dragon.head.rotation.x = climb * 0.2 - (firing ? 0.06 : 0) + Math.sin(time * 1.3) * 0.022;
  dragon.head.rotation.y = turn * 0.22 + Math.sin(time * 0.7) * 0.018;
  dragon.head.rotation.z = -turn * 0.08;

  // Jaw opens while spitting fire.
  dragon.jawOpen = lerp(dragon.jawOpen, firing ? 1 : 0, 1 - Math.exp(-14 * dt));
  dragon.jaw.position.y = -0.35 - dragon.jawOpen * 0.14;
  dragon.jaw.rotation.x = -dragon.jawOpen * 0.24;

  dragon.flameLight.intensity = lerp(dragon.flameLight.intensity, firing ? 340 : 0, 1 - Math.exp(-11 * dt));
  dragon.throatMat.opacity = lerp(dragon.throatMat.opacity, firing ? 0.95 : 0, 1 - Math.exp(-11 * dt));
  dragon.eyeMat.emissiveIntensity = 2.9 + (firing ? 1.7 : 0) + Math.sin(time * 5) * 0.25;

  // Whip-like tail wave, independent of root orientation.
  for (const { pivot, t } of dragon.tailNodes) {
    const wave = time * 2.35 - t * 3.5;
    const x = Math.sin(wave) * 0.6 * t * t + Math.sin(time * 1.1 + t * 2.2) * 0.1 * t;
    const y = 0.05 + Math.sin(time * 1.75 - t * 2.8) * 0.25 * t * t - 0.1 * t;
    const z = dragon.tailStartZ + t * dragon.tailLength;

    pivot.position.set(x, y, z);

    const dx = Math.cos(wave) * 2.35 * 0.6 * t * t + Math.sin(wave) * 2 * 0.6 * t;
    const dy = Math.cos(time * 1.75 - t * 2.8) * 1.75 * 0.25 * t * t - 0.1;
    pivot.rotation.y = Math.atan2(dx, dragon.tailLength);
    pivot.rotation.x = -Math.atan2(dy, dragon.tailLength);
    pivot.rotation.z = dragon.group.rotation.z * 0.35;
  }

  // Tail fin trails the last segment.
  const last = dragon.tailNodes[dragon.tailNodes.length - 1].pivot;
  dragon.tailFin.position.copy(last.position);
  dragon.tailFin.rotation.set(last.rotation.x, last.rotation.y, last.rotation.z, 'YXZ');
  dragon.tailFin.translateZ(0.42);
}
