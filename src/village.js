import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TAU, terrainHeight, clamp, angleDelta } from './noise.js';

// A small farming village on the flat ground east of the starting flight path,
// plus a flock of sheep that graze around it. Houses and sheep can be burned
// or killed by the dragon's fire.

export const VILLAGE_CENTER = { x: 94, z: 280 };

const HOUSE_TONES = [
  { wall: 0xe6d6b8, roof: 0xa8553a },
  { wall: 0xdcc9a6, roof: 0x6c5b52 },
  { wall: 0xe9dcc4, roof: 0xb08a4a },
  { wall: 0xd8c5a2, roof: 0x8a4a3e },
  { wall: 0xe2d1b5, roof: 0x5f6a55 },
];

const SHEEP_OFFSETS = [
  [22, 6],
  [25, -10],
  [12, -24],
  [-6, -24],
  [-22, -16],
  [-28, 2],
  [-20, 18],
  [-4, 24],
  [10, 24],
];

const WOOL_TONES = [0xece4d2, 0xdfd5bd, 0xd2c6aa, 0xf1e9d8];

function makeGlowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255, 216, 142, 0.95)');
  grad.addColorStop(0.3, 'rgba(255, 136, 56, 0.6)');
  grad.addColorStop(0.65, 'rgba(255, 84, 22, 0.18)');
  grad.addColorStop(1, 'rgba(255, 60, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function mergeBoxes(boxes) {
  const parts = boxes.map(([w, h, d, x = 0, y = 0, z = 0]) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    if (x || y || z) geo.translate(x, y, z);
    return geo;
  });
  const merged = mergeGeometries(parts);
  parts.forEach((geo) => geo.dispose());
  return merged;
}

function buildHouse(scene, spot, index, shared, glowTex) {
  const { x, z, yaw } = spot;
  const sx = 6.0 + (index % 2) * 0.5;
  const sz = 4.8 + ((index + 1) % 2) * 0.4;
  const wallH = 3.2 + (index % 3) * 0.2;
  const roofH = 2.4 + (index % 2) * 0.3;

  // Sample the ground under the four corners so the stone base reaches down
  // on slopes and the floor sits above the highest corner.
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [cx, cz] of [
    [0, 0],
    [-sx / 2, -sz / 2],
    [sx / 2, -sz / 2],
    [-sx / 2, sz / 2],
    [sx / 2, sz / 2],
  ]) {
    const wx = x + cx * cos + cz * sin;
    const wz = z - cx * sin + cz * cos;
    const h = terrainHeight(wx, wz);
    minY = Math.min(minY, h);
    maxY = Math.max(maxY, h);
  }
  const floorY = maxY + 0.1;
  const foundH = floorY - minY + 0.9;

  const tone = HOUSE_TONES[index % HOUSE_TONES.length];
  const wallMat = new THREE.MeshStandardMaterial({
    color: tone.wall,
    roughness: 0.92,
    metalness: 0,
    flatShading: true,
  });
  const roofMat = new THREE.MeshStandardMaterial({
    color: tone.roof,
    roughness: 0.86,
    metalness: 0.04,
    flatShading: true,
  });

  const group = new THREE.Group();
  group.position.set(x, floorY, z);
  group.rotation.y = yaw;

  // Stone foundation.
  const foundation = new THREE.Mesh(shared.unitBox, shared.foundationMat);
  foundation.scale.set(sx + 0.7, foundH, sz + 0.7);
  foundation.position.y = -foundH / 2 + 0.02;
  foundation.receiveShadow = true;
  group.add(foundation);

  // Plaster walls.
  const walls = new THREE.Mesh(shared.unitBox, wallMat);
  walls.scale.set(sx, wallH, sz);
  walls.position.y = wallH / 2;
  walls.castShadow = true;
  walls.receiveShadow = true;
  group.add(walls);

  // Dark timber frame: corner posts and top beams.
  const timberBoxes = [];
  for (const tx of [-sx / 2, sx / 2]) {
    for (const tz of [-sz / 2, sz / 2]) {
      timberBoxes.push([0.26, wallH + 0.12, 0.26, tx, (wallH + 0.12) / 2, tz]);
    }
  }
  for (const ty of [wallH - 0.12]) {
    timberBoxes.push([sx + 0.3, 0.24, 0.26, 0, ty, sz / 2]);
    timberBoxes.push([sx + 0.3, 0.24, 0.26, 0, ty, -sz / 2]);
    timberBoxes.push([0.26, 0.24, sz + 0.3, sx / 2, ty, 0]);
    timberBoxes.push([0.26, 0.24, sz + 0.3, -sx / 2, ty, 0]);
  }
  timberBoxes.push([sx + 0.3, 0.22, 0.26, 0, 1.9, sz / 2]);
  const timber = new THREE.Mesh(mergeBoxes(timberBoxes), shared.woodMat);
  group.add(timber);

  // Four-sided hip roof.
  const roof = new THREE.Mesh(shared.roofGeo, roofMat);
  const rw = (sx / 2 + 0.9) * Math.SQRT2;
  const rd = (sz / 2 + 0.9) * Math.SQRT2;
  roof.scale.set(rw, roofH, rd);
  roof.position.y = wallH + roofH / 2;
  roof.castShadow = true;
  group.add(roof);

  // Chimney.
  const chimneyX = sx * 0.26;
  const chimneyZ = -sz * 0.2;
  const chimneyH = 1.7;
  const chimneyY = wallH + roofH * 0.55;
  const chimney = new THREE.Mesh(shared.unitBox, shared.foundationMat);
  chimney.scale.set(0.55, chimneyH, 0.55);
  chimney.position.set(chimneyX, chimneyY, chimneyZ);
  chimney.castShadow = true;
  group.add(chimney);
  const chimneyTop = chimneyY + chimneyH / 2;

  // Door on the front wall (local +Z faces the village green).
  const door = new THREE.Mesh(shared.doorGeo, shared.woodMat);
  door.position.set(0, 0.86, sz / 2 + 0.06);
  group.add(door);

  // Warm windows, merged into one mesh per house so they switch off together.
  const windowBoxes = [
    [0.7, 0.82, 0.1, -1.9, 1.85, sz / 2 + 0.05],
    [0.7, 0.82, 0.1, 1.9, 1.85, sz / 2 + 0.05],
    [0.1, 0.82, 0.7, sx / 2 + 0.05, 1.85, 0],
    [0.1, 0.82, 0.7, -sx / 2 - 0.05, 1.85, 0],
  ];
  const windows = new THREE.Mesh(mergeBoxes(windowBoxes), shared.windowMat);
  group.add(windows);

  // Warm firelight over a burned house.
  const glowMat = new THREE.SpriteMaterial({
    map: glowTex,
    color: 0xffb066,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  const glow = new THREE.Sprite(glowMat);
  glow.position.set(0, wallH * 0.5, 0);
  glow.scale.set(11, 8, 1);
  glow.visible = false;
  group.add(glow);

  scene.add(group);

  return {
    group,
    x,
    z,
    yaw,
    floorY,
    halfW: sx / 2,
    halfD: sz / 2,
    wallH,
    roofH,
    chimneyLocal: { x: chimneyX, y: chimneyTop, z: chimneyZ },
    wallMat,
    roofMat,
    wallColor: tone.wall,
    roofColor: tone.roof,
    windows,
    glow,
    glowMat,
    heat: 0,
    heatSpark: 0,
    burned: false,
    emberTimer: 0,
    phase: index * 1.7 + 0.4,
  };
}

function buildWell(scene, shared) {
  const x = VILLAGE_CENTER.x;
  const z = VILLAGE_CENTER.z;
  const y = Math.max(terrainHeight(x, z), 0.4);
  const group = new THREE.Group();
  group.position.set(x, y, z);

  const base = new THREE.Mesh(shared.wellBaseGeo, shared.foundationMat);
  base.position.y = 0.45;
  base.castShadow = true;
  base.receiveShadow = true;
  group.add(base);

  const posts = new THREE.Mesh(shared.wellPostsGeo, shared.woodMat);
  posts.castShadow = true;
  group.add(posts);

  const roof = new THREE.Mesh(shared.wellRoofGeo, shared.woodMat);
  roof.position.y = 2.75;
  roof.castShadow = true;
  group.add(roof);

  scene.add(group);
  return group;
}

function buildSheep(scene, shared, ox, oz, index) {
  const homeX = VILLAGE_CENTER.x + ox;
  const homeZ = VILLAGE_CENTER.z + oz;
  const y = Math.max(terrainHeight(homeX, homeZ), 0.4);

  const woolColor = WOOL_TONES[index % WOOL_TONES.length];
  const woolMat = new THREE.MeshStandardMaterial({
    color: woolColor,
    roughness: 0.96,
    metalness: 0,
    flatShading: true,
  });

  const group = new THREE.Group();
  group.rotation.order = 'YXZ';
  group.position.set(homeX, y, homeZ);
  group.rotation.y = index * 1.7;

  const body = new THREE.Mesh(shared.sheepBodyGeo, woolMat);
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);

  const legs = new THREE.Mesh(shared.sheepLegsGeo, shared.sheepDarkMat);
  group.add(legs);

  const headPivot = new THREE.Group();
  headPivot.position.set(0, 1.02, 0.62);
  const head = new THREE.Mesh(shared.sheepHeadGeo, shared.sheepDarkMat);
  head.position.set(0, 0.08, 0.44);
  head.castShadow = true;
  headPivot.add(head);
  group.add(headPivot);

  scene.add(group);

  return {
    group,
    headPivot,
    woolMat,
    woolColor,
    homeX,
    homeZ,
    x: homeX,
    z: homeZ,
    heading: index * 1.7,
    targetX: homeX,
    targetZ: homeZ,
    timer: 0.8 + (index % 4) * 0.7,
    walking: false,
    dead: false,
    dieTimer: 0,
    fallDir: 1,
    heat: 0,
    phase: index * 1.31,
  };
}

export function buildVillage(scene, textures) {
  const glowTex = makeGlowTexture();
  const shared = {
    unitBox: new THREE.BoxGeometry(1, 1, 1),
    roofGeo: (() => {
      const geo = new THREE.ConeGeometry(1, 1, 4);
      geo.rotateY(Math.PI / 4);
      return geo;
    })(),
    doorGeo: new THREE.BoxGeometry(0.95, 1.72, 0.14),
    foundationMat: new THREE.MeshStandardMaterial({
      color: 0x6d645b,
      roughness: 0.95,
      metalness: 0,
      normalMap: textures?.rockNormal ?? null,
      normalScale: new THREE.Vector2(0.6, 0.6),
      flatShading: true,
    }),
    woodMat: new THREE.MeshStandardMaterial({
      color: 0x4a3226,
      roughness: 0.9,
      metalness: 0,
      flatShading: true,
    }),
    windowMat: new THREE.MeshBasicMaterial({ color: 0xffcf7a }),
    // Well.
    wellBaseGeo: new THREE.CylinderGeometry(1.25, 1.42, 0.9, 8),
    wellPostsGeo: mergeBoxes([
      [0.18, 2.1, 0.18, -1.05, 1.05, 0],
      [0.18, 2.1, 0.18, 1.05, 1.05, 0],
      [2.3, 0.16, 0.16, 0, 1.95, 0],
    ]),
    wellRoofGeo: (() => {
      const geo = new THREE.ConeGeometry(1.9, 1.0, 4);
      geo.rotateY(Math.PI / 4);
      return geo;
    })(),
    // Sheep.
    sheepBodyGeo: (() => {
      const geo = new THREE.IcosahedronGeometry(0.72, 1);
      geo.scale(1.25, 0.95, 1.5);
      geo.translate(0, 0.9, 0);
      return geo;
    })(),
    sheepHeadGeo: new THREE.SphereGeometry(0.3, 8, 6).scale(0.95, 1.05, 1.25),
    sheepLegsGeo: mergeBoxes([
      [0.16, 0.62, 0.16, -0.4, 0.31, 0.5],
      [0.16, 0.62, 0.16, 0.4, 0.31, 0.5],
      [0.16, 0.62, 0.16, -0.4, 0.31, -0.5],
      [0.16, 0.62, 0.16, 0.4, 0.31, -0.5],
    ]),
    sheepDarkMat: new THREE.MeshStandardMaterial({
      color: 0x3d322c,
      roughness: 0.9,
      metalness: 0,
      flatShading: true,
    }),
  };

  // Five houses in a ring around the green, each turned toward the well.
  const houses = [];
  for (let i = 0; i < 5; i++) {
    const angle = 0.25 + (i / 5) * TAU;
    const x = VILLAGE_CENTER.x + Math.cos(angle) * 13.5;
    const z = VILLAGE_CENTER.z + Math.sin(angle) * 13.5;
    const dx = VILLAGE_CENTER.x - x;
    const dz = VILLAGE_CENTER.z - z;
    const yaw = Math.atan2(dx, dz);
    houses.push(buildHouse(scene, { x, z, yaw }, i, shared, glowTex));
  }

  buildWell(scene, shared);

  const animals = SHEEP_OFFSETS.map(([ox, oz], i) => buildSheep(scene, shared, ox, oz, i));

  const village = {
    houses,
    animals,
    center: VILLAGE_CENTER,

    burnHouse(house) {
      if (house.burned) return;
      house.burned = true;
      house.heat = 1;
      house.emberTimer = 0;
      house.wallMat.color.setHex(0x3a2f2b);
      house.wallMat.emissive.setHex(0x5a1d07);
      house.wallMat.emissiveIntensity = 0.5;
      house.roofMat.color.setHex(0x241a17);
      house.roofMat.emissive.setHex(0x4a1706);
      house.roofMat.emissiveIntensity = 0.45;
      house.windows.visible = false;
      house.glow.visible = true;
      house.glowMat.opacity = 0.6;
    },

    killAnimal(animal) {
      if (animal.dead) return;
      animal.dead = true;
      animal.heat = 1;
      animal.dieTimer = 0;
      animal.fallDir = Math.random() < 0.5 ? -1 : 1;
      animal.walking = false;
      animal.woolMat.color.setHex(0x4a423b);
    },

    reset() {
      for (const house of houses) {
        house.burned = false;
        house.heat = 0;
        house.heatSpark = 0;
        house.emberTimer = 0;
        house.wallMat.color.setHex(house.wallColor);
        house.wallMat.emissive.setHex(0x000000);
        house.wallMat.emissiveIntensity = 0;
        house.roofMat.color.setHex(house.roofColor);
        house.roofMat.emissive.setHex(0x000000);
        house.roofMat.emissiveIntensity = 0;
        house.windows.visible = true;
        house.glow.visible = false;
        house.glowMat.opacity = 0;
      }
      for (const animal of animals) {
        animal.dead = false;
        animal.dieTimer = 0;
        animal.heat = 0;
        animal.walking = false;
        animal.timer = 1 + (animal.phase % 2);
        animal.x = animal.homeX;
        animal.z = animal.homeZ;
        animal.targetX = animal.homeX;
        animal.targetZ = animal.homeZ;
        animal.heading = animal.phase % TAU;
        animal.woolMat.color.setHex(animal.woolColor);
        animal.group.visible = true;
        animal.group.rotation.z = 0;
        animal.group.rotation.y = animal.heading;
        animal.group.position.set(
          animal.homeX,
          Math.max(terrainHeight(animal.homeX, animal.homeZ), 0.4),
          animal.homeZ,
        );
        animal.headPivot.rotation.x = 0;
      }
    },
  };

  return village;
}

/**
 * Animate the village: burned houses shed embers, and the sheep graze, walk
 * around their pasture, or fall where the dragon struck them.
 */
export function updateVillage(village, dt, time, particles) {
  for (const house of village.houses) {
    if (!house.burned) continue;
    const pulse = 0.5 + 0.5 * Math.sin(time * 5.2 + house.phase);
    house.glowMat.opacity = 0.45 + pulse * 0.3;
    house.glow.scale.set(10 + pulse * 1.8, 7.5 + pulse * 1.4, 1);

    house.emberTimer -= dt;
    if (house.emberTimer <= 0) {
      house.emberTimer = 0.14 + Math.random() * 0.16;
      const cx = house.x + (Math.random() - 0.5) * house.halfW * 1.2;
      const cz = house.z + (Math.random() - 0.5) * house.halfD * 1.2;
      const cy = house.floorY + 1.0 + Math.random() * (house.wallH + 1.2);
      particles.spawn({
        position: { x: cx, y: cy, z: cz },
        velocity: {
          x: (Math.random() - 0.5) * 2.4,
          y: 2.4 + Math.random() * 3.4,
          z: (Math.random() - 0.5) * 2.4,
        },
        color: Math.random() < 0.55 ? [1.0, 0.42, 0.1] : [1.0, 0.7, 0.28],
        size: 0.8 + Math.random() * 1.2,
        life: 1.0 + Math.random() * 1.2,
        gravity: 1.1,
        drag: 0.35,
      });
    }
  }

  for (const animal of village.animals) {
    const group = animal.group;

    if (animal.dead) {
      if (!group.visible) continue;
      animal.dieTimer += dt;
      const k = clamp(animal.dieTimer / 0.42, 0, 1);
      const ease = 1 - (1 - k) * (1 - k);
      group.rotation.z = animal.fallDir * 1.42 * ease;
      if (animal.dieTimer > 1.5) group.position.y -= dt * 0.7;
      if (animal.dieTimer > 2.4) group.visible = false;
      continue;
    }

    animal.timer -= dt;
    if (animal.timer <= 0) {
      if (animal.walking || Math.random() < 0.45) {
        // Graze for a while.
        animal.walking = false;
        animal.timer = 2.0 + Math.random() * 3.0;
      } else {
        // Walk to a new spot inside the pasture.
        const angle = Math.random() * TAU;
        const radius = 2.5 + Math.random() * 6.5;
        animal.targetX = animal.homeX + Math.cos(angle) * radius;
        animal.targetZ = animal.homeZ + Math.sin(angle) * radius;
        animal.walking = true;
        animal.timer = 1.4 + Math.random() * 2.6;
      }
    }

    let moving = 0;
    if (animal.walking) {
      const dx = animal.targetX - animal.x;
      const dz = animal.targetZ - animal.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.15) {
        const speed = 1.05;
        const step = Math.min(dist, speed * dt);
        animal.x += (dx / dist) * step;
        animal.z += (dz / dist) * step;
        const wanted = Math.atan2(dx, dz);
        animal.heading += clamp(angleDelta(animal.heading, wanted), -2.8 * dt, 2.8 * dt);
        moving = 1;
      } else {
        animal.walking = false;
        animal.timer = 1.5 + Math.random() * 2.5;
      }
    }

    const ground = Math.max(terrainHeight(animal.x, animal.z), 0.35);
    const bob = moving ? Math.abs(Math.sin(time * 6.2 + animal.phase)) * 0.045 : 0;
    group.position.set(animal.x, ground + bob, animal.z);
    group.rotation.y = animal.heading;
    group.rotation.z = 0;

    // Head dips to graze when standing still.
    const graze = moving ? 0 : clamp(0.45 + Math.sin(time * 0.9 + animal.phase) * 0.2, 0.2, 0.7);
    const nod = moving ? Math.sin(time * 4.2 + animal.phase) * 0.1 - 0.05 : 0;
    const headX = animal.headPivot.rotation.x || 0;
    animal.headPivot.rotation.x = clamp(headX + (graze + nod - headX) * (1 - Math.exp(-6 * dt)), 0, 1);
  }
}
