import * as THREE from 'three';
import {
  TAU,
  WORLD_RADIUS,
  VOLCANO,
  terrainHeight,
  clamp,
  lerp,
  smoothstep,
  mulberry32,
} from './noise.js';
import { getProceduralTextures } from './textures.js';
import { buildVillage, updateVillage } from './village.js';

// Height fog. These chunks replace Three's built-in fog shader code, so every
// fogged material gets the same mist: thick near the ground and thinning out
// with altitude. FogExp2 carries the colour and the density at sea level.
const HEIGHT_FOG_FALLOFF = 30; // metres over which the mist fades out

function installHeightFog() {
  THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG

	varying float vFogDepth;
	varying vec3 vFogWorldPos;

#endif
`;

  THREE.ShaderChunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG

	vFogDepth = - mvPosition.z;
	// View space point back to world space (the view matrix is rigid).
	vFogWorldPos = transpose( mat3( viewMatrix ) ) * mvPosition.xyz + cameraPosition;

#endif
`;

  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG

	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogWorldPos;

	#ifdef FOG_EXP2

		uniform float fogDensity;

	#else

		uniform float fogNear;
		uniform float fogFar;

	#endif

#endif
`;

  THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG

	#ifdef FOG_EXP2

		// Exponential height fog: density = fogDensity * exp( - y / falloff ).
		// Integrate it along the view ray, between the camera and the fragment.
		const float HEIGHT_FOG_FALLOFF = ${HEIGHT_FOG_FALLOFF.toFixed(1)};
		vec3 fogDelta = vFogWorldPos - cameraPosition;
		float fogDist = length( fogDelta );
		float fogDy = fogDelta.y / HEIGHT_FOG_FALLOFF;
		float fogBase = fogDensity * exp( - cameraPosition.y / HEIGHT_FOG_FALLOFF );
		float fogIntegral = abs( fogDy ) > 0.0001 ? ( 1.0 - exp( - fogDy ) ) / fogDy : 1.0;
		float fogFactor = 1.0 - exp( - fogBase * fogDist * fogIntegral );

	#else

		float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );

	#endif

	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );

#endif
`;
}

installHeightFog();

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// Tileable-free hash noise that both the sky and the environment map share.
const SKY_NOISE = /* glsl */ `
  float skyHash(vec2 p) {
    p = fract(p * vec2(127.1, 311.7));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
  }

  float skyNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = skyHash(i);
    float b = skyHash(i + vec2(1.0, 0.0));
    float c = skyHash(i + vec2(0.0, 1.0));
    float d = skyHash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  float skyFbm(vec2 p) {
    float sum = 0.0;
    float amp = 0.5;
    // Rotate each octave so the layers do not line up.
    mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
    for (int i = 0; i < 5; i++) {
      sum += amp * skyNoise(p);
      p = rot * p * 2.03 + 11.7;
      amp *= 0.5;
    }
    return sum;
  }

  // Cloud deck for a view direction. Returns colour and coverage alpha.
  vec3 skyClouds(vec3 d, vec3 sunDir, float time, float sd, out float alpha) {
    alpha = 0.0;
    float h = d.y;
    if (h < 0.01) return vec3(1.0);

    float cam = smoothstep(0.0, 0.2, h);
    vec2 wind = vec2(time * 0.011, time * 0.004);

    // Low cloud bank: the ray hits a plane above the horizon, so clouds
    // bunch up near the horizon and open out overhead.
    vec2 p = d.xz / (h + 0.22) * 1.15 + wind;
    float n = skyFbm(p);
    float nSun = skyFbm(p + normalize(sunDir.xz + vec2(1e-5)) * 0.24);
    float dens = smoothstep(0.5, 0.78, n);

    // Faces turned to the sun are bright; thick and far parts stay violet.
    float lit = clamp(0.5 + (n - nSun) * 2.8 + pow(sd, 4.0) * 0.5, 0.0, 1.0);
    vec3 litCol = mix(vec3(1.0, 0.5, 0.28), vec3(1.0, 0.86, 0.68), pow(sd, 2.0));
    vec3 shadeCol = vec3(0.2, 0.14, 0.32);
    vec3 cloud = mix(shadeCol, litCol, lit);

    // High, thin wisps stretched across the upper sky.
    vec2 w = d.xz / (h + 0.4) * 2.1 + wind * 0.7 + 4.3;
    float wn = skyFbm(vec2(w.x * 0.55 + w.y * 0.18, w.y * 2.2));
    float wisp = smoothstep(0.55, 0.92, wn);
    vec3 wispCol = mix(vec3(0.95, 0.5, 0.62), vec3(1.0, 0.78, 0.6), pow(sd, 1.5));

    vec3 col = mix(wispCol, cloud, dens);
    alpha = clamp(max(dens, wisp * (1.0 - dens * 0.65)), 0.0, 1.0) * cam;
    return col;
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  uniform vec3 uTop;
  uniform vec3 uMid;
  uniform vec3 uHorizon;
  uniform vec3 uBottom;
  uniform vec3 uSunDir;
  uniform float uTime;
  varying vec3 vDir;

  void main() {
    vec3 d = normalize(vDir);
    float h = d.y;

    // Vertical sunset gradient with a warm band at the horizon.
    vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.26, h));
    col = mix(col, uTop, smoothstep(0.18, 0.78, h));
    col = mix(col, uBottom, smoothstep(0.0, -0.3, h));

    float sd = max(dot(d, uSunDir), 0.0);
    col += vec3(1.0, 0.38, 0.14) * pow(sd, 3.0) * 0.26;
    col += vec3(1.0, 0.62, 0.3) * pow(sd, 24.0) * 0.55;
    col += vec3(1.0, 0.78, 0.5) * pow(sd, 180.0) * 1.1;

    // Stars fade in high in the sky on the side away from the sun.
    float starFade = smoothstep(0.28, 0.7, h) * (1.0 - smoothstep(0.2, 0.75, sd));
    vec2 sp = d.xz / (d.y + 0.5) * 150.0;
    vec2 cell = floor(sp);
    vec2 f = fract(sp) - 0.5;
    float rnd = skyHash(cell + 5.3);
    vec2 off = (vec2(skyHash(cell + 1.7), skyHash(cell + 9.1)) - 0.5) * 0.55;
    float star = smoothstep(0.16, 0.0, length(f - off)) * step(0.9, rnd);
    float twinkle = 0.55 + 0.45 * sin(uTime * (1.2 + rnd * 2.6) + rnd * 60.0);
    col += vec3(0.82, 0.88, 1.0) * star * twinkle * starFade * (0.35 + rnd * 0.55);

    // Drifting procedural clouds lit by the low sun.
    float cover;
    vec3 cloud = skyClouds(d, uSunDir, uTime, sd, cover);
    col = mix(col, cloud, cover);

    float disc = smoothstep(0.99945, 0.9998, sd);
    col += vec3(1.0, 0.86, 0.62) * disc * 3.2 * (1.0 - cover * 0.85);

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function makeGlowTexture(stops) {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeWaterTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');

  const base = ctx.createLinearGradient(0, 0, 256, 256);
  base.addColorStop(0, '#14495e');
  base.addColorStop(0.45, '#1b6177');
  base.addColorStop(1, '#0f3c52');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, 256, 256);

  const rng = mulberry32(77);
  for (let i = 0; i < 46; i++) {
    const y = rng() * 256;
    const x = rng() * 256 - 60;
    const length = 50 + rng() * 130;
    const warm = rng() > 0.55;
    ctx.strokeStyle = warm ? 'rgba(255, 173, 112, 0.22)' : 'rgba(150, 225, 235, 0.2)';
    ctx.lineWidth = 1 + rng() * 2.2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + length * 0.5, y + (rng() - 0.5) * 14, x + length, y + (rng() - 0.5) * 8);
    ctx.stroke();
    // Wrap the stroke so the texture tiles.
    ctx.beginPath();
    ctx.moveTo(x - 256, y);
    ctx.quadraticCurveTo(x - 256 + length * 0.5, y + 4, x - 256 + length, y);
    ctx.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(20, 20);
  texture.anisotropy = 4;
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function buildSky(scene, sunDir) {
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      uTop: { value: new THREE.Color(0x0c1230) },
      uMid: { value: new THREE.Color(0x4a3568) },
      uHorizon: { value: new THREE.Color(0xff9558) },
      uBottom: { value: new THREE.Color(0x1b1326) },
      uSunDir: { value: sunDir.clone() },
      uTime: { value: 0 },
    },
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_NOISE + SKY_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1000, 32, 18), skyMat);
  sky.renderOrder = -100;
  sky.frustumCulled = false;
  scene.add(sky);
  return sky;
}

const ENV_FRAGMENT = /* glsl */ `
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunDir;
  varying vec3 vDir;

  void main() {
    vec3 d = normalize(vDir);
    vec3 col = mix(uHorizon, uZenith, smoothstep(0.0, 0.75, d.y));
    col = mix(col, uGround, smoothstep(0.0, -0.35, d.y));
    float sd = max(dot(d, uSunDir), 0.0);
    col += vec3(1.0, 0.55, 0.25) * pow(sd, 12.0) * 0.9;
    // Small, very bright sun disc: gives metal and water tight highlights.
    col += vec3(1.0, 0.85, 0.6) * pow(sd, 220.0) * 14.0;
    // Match the clouds in the visible sky so reflections see them too.
    float cover;
    vec3 cloud = skyClouds(d, uSunDir, 0.0, sd, cover);
    col = mix(col, cloud * 0.78, cover * 0.85);
    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * Pre-filter the sunset sky into an environment map. MeshStandardMaterial
 * uses it for indirect light and reflections on metal, water and crystals.
 */
export function createEnvironmentTexture(renderer) {
  const sunDir = new THREE.Vector3(-0.42, 0.2, -0.9).normalize();
  const envScene = new THREE.Scene();
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uZenith: { value: new THREE.Color(0x1b2448) },
      uHorizon: { value: new THREE.Color(0xffb07a) },
      uGround: { value: new THREE.Color(0x3a2418) },
      uSunDir: { value: sunDir.clone() },
    },
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_NOISE + ENV_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
  });
  const geo = new THREE.SphereGeometry(50, 32, 18);
  envScene.add(new THREE.Mesh(geo, mat));
  const pmrem = new THREE.PMREMGenerator(renderer);
  const target = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  geo.dispose();
  mat.dispose();
  return target.texture;
}

function buildTerrain(scene, textures) {
  const size = 1120;
  const segments = 196;
  const base = new THREE.PlaneGeometry(size, size, segments, segments);
  base.rotateX(-Math.PI / 2);

  const basePos = base.attributes.position;
  for (let i = 0; i < basePos.count; i++) {
    const x = basePos.getX(i);
    const z = basePos.getZ(i);
    basePos.setY(i, terrainHeight(x, z));
  }

  // Non-indexed mesh so each triangle can get one clean colour.
  const geo = base.toNonIndexed();
  base.dispose();
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);

  const palette = {
    sand: new THREE.Color(0xd9b473),
    sandWarm: new THREE.Color(0xc79b5b),
    grassLow: new THREE.Color(0x789247),
    grassMid: new THREE.Color(0x55753c),
    forest: new THREE.Color(0x3d5f39),
    moss: new THREE.Color(0x4c6c3f),
    rock: new THREE.Color(0x756558),
    rockWarm: new THREE.Color(0x8c7663),
    rockDark: new THREE.Color(0x5b504c),
    snow: new THREE.Color(0xefe6da),
    snowShade: new THREE.Color(0xd2c5bc),
  };
  const col = new THREE.Color();
  const temp = new THREE.Color();
  const rng = mulberry32(4242);

  for (let i = 0; i < pos.count; i += 3) {
    const x = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3;
    const y = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3;
    const z = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;

    // Face steepness from the triangle normal.
    const ax = pos.getX(i + 1) - pos.getX(i);
    const ay = pos.getY(i + 1) - pos.getY(i);
    const az = pos.getZ(i + 1) - pos.getZ(i);
    const bx = pos.getX(i + 2) - pos.getX(i);
    const by = pos.getY(i + 2) - pos.getY(i);
    const bz = pos.getZ(i + 2) - pos.getZ(i);
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    const invLen = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
    const steep = 1 - Math.abs(ny * invLen);

    if (y < 1.1) {
      col.copy(palette.sand).lerp(palette.sandWarm, rng());
    } else if (y < 3.2) {
      col.copy(palette.sand).lerp(palette.grassLow, smoothstep(1.1, 3.2, y));
    } else if (y < 10) {
      col.copy(palette.grassLow).lerp(palette.grassMid, smoothstep(3.2, 10, y));
    } else if (y < 19) {
      col.copy(palette.grassMid).lerp(palette.forest, smoothstep(10, 19, y));
    } else if (y < 27) {
      col.copy(palette.forest).lerp(palette.rock, smoothstep(19, 27, y));
    } else if (y < 38) {
      col.copy(palette.rock).lerp(palette.rockWarm, smoothstep(27, 38, y) * 0.85);
    } else {
      col.copy(palette.snowShade).lerp(palette.snow, smoothstep(38, 49, y));
    }

    // Steep cliffs show bare rock.
    if (steep > 0.34) {
      temp.copy(steep > 0.62 ? palette.rockDark : palette.rock);
      col.lerp(temp, smoothstep(0.34, 0.7, steep) * 0.78);
    }

    // Soften the very top of the mountain with snow, even on ridges.
    if (y > 43 && steep < 0.55) {
      col.lerp(palette.snow, smoothstep(43, 54, y) * 0.55);
    }

    const variation = 0.9 + rng() * 0.2;
    col.multiplyScalar(variation);

    for (let k = 0; k < 3; k++) {
      colors[(i + k) * 3] = col.r;
      colors[(i + k) * 3 + 1] = col.g;
      colors[(i + k) * 3 + 2] = col.b;
    }
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: textures.terrainColor,
    normalMap: textures.terrainNormal,
    normalScale: new THREE.Vector2(0.65, 0.65),
    aoMap: textures.terrainPbr,
    aoMapIntensity: 0.75,
    roughnessMap: textures.terrainPbr,
    roughness: 0.96,
    metalness: 0,
    flatShading: true,
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  scene.add(mesh);
  return mesh;
}

function buildTrees(scene, textures) {
  const rng = mulberry32(1337);
  const spots = [];
  let attempts = 0;
  while (spots.length < 230 && attempts < 5000) {
    attempts++;
    const angle = rng() * TAU;
    const radius = Math.sqrt(rng()) * 342;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const h = terrainHeight(x, z);
    if (h < 3.4 || h > 22.5) continue;
    // Keep the summit and crater clear.
    if (Math.hypot(x - VOLCANO.x, z - VOLCANO.z) < 34) continue;
    // Keep the starting approach clear of trees right in front of the player.
    if (Math.abs(x) < 7 && z > 235 && z < 345) continue;

    let tooClose = false;
    for (const s of spots) {
      if ((s.x - x) * (s.x - x) + (s.z - z) * (s.z - z) < 12) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    spots.push({
      x,
      z,
      y: h,
      scale: 0.72 + rng() * 0.7,
      yaw: rng() * TAU,
      tint: rng(),
    });
  }

  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.4, 2.6, 6);
  trunkGeo.translate(0, 1.3, 0);
  const layerGeos = [
    { geo: new THREE.ConeGeometry(1.95, 2.9, 7), y: 3.35 },
    { geo: new THREE.ConeGeometry(1.45, 2.45, 7), y: 4.95 },
    { geo: new THREE.ConeGeometry(0.98, 2.05, 7), y: 6.35 },
  ];
  layerGeos.forEach((layer) => layer.geo.translate(0, layer.y, 0));

  const trunkMat = new THREE.MeshStandardMaterial({
    color: 0x4b3025,
    normalMap: textures.rockNormal,
    normalScale: new THREE.Vector2(0.7, 0.7),
    aoMap: textures.rockPbr,
    aoMapIntensity: 0.8,
    roughnessMap: textures.rockPbr,
    roughness: 0.95,
    flatShading: true,
  });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, flatShading: true });

  const greenTones = [0x2f5838, 0x3b633c, 0x4a6b3b, 0x566a37];
  const autumnTones = [0x91552b, 0xa8562a, 0xb36c2c];

  const trunk = new THREE.InstancedMesh(trunkGeo, trunkMat, spots.length);
  const layers = layerGeos.map((layer) => new THREE.InstancedMesh(layer.geo, leafMat, spots.length));

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();

  spots.forEach((tree, i) => {
    dummy.position.set(tree.x, tree.y - 0.25, tree.z);
    dummy.rotation.set(0, tree.yaw, 0);
    dummy.scale.setScalar(tree.scale);
    dummy.updateMatrix();
    trunk.setMatrixAt(i, dummy.matrix);

    const autumn = tree.tint > 0.84;
    const palette = autumn ? autumnTones : greenTones;
    color.setHex(palette[Math.floor(rng() * palette.length)]);
    color.multiplyScalar(0.85 + rng() * 0.3);

    layers.forEach((layer, li) => {
      layer.setMatrixAt(i, dummy.matrix);
      color.multiplyScalar(li === 0 ? 1 : 1.07 + rng() * 0.06);
      layer.setColorAt(i, color);
    });
  });

  trunk.castShadow = true;
  trunk.receiveShadow = true;
  trunk.instanceMatrix.needsUpdate = true;
  scene.add(trunk);

  for (const layer of layers) {
    layer.castShadow = true;
    layer.receiveShadow = true;
    layer.instanceMatrix.needsUpdate = true;
    if (layer.instanceColor) layer.instanceColor.needsUpdate = true;
    scene.add(layer);
  }

  return { count: spots.length };
}

function buildRocks(scene, textures) {
  const rng = mulberry32(9001);
  const count = 58;
  const geo = new THREE.DodecahedronGeometry(1, 0);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    normalMap: textures.rockNormal,
    normalScale: new THREE.Vector2(1.1, 1.1),
    aoMap: textures.rockPbr,
    aoMapIntensity: 0.9,
    roughnessMap: textures.rockPbr,
    roughness: 0.96,
    flatShading: true,
  });
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  const tones = [0x72645b, 0x837266, 0x5f5753, 0x8d7a6a];

  let placed = 0;
  let attempts = 0;
  while (placed < count && attempts < 2500) {
    attempts++;
    const angle = rng() * TAU;
    const radius = Math.sqrt(rng()) * 410;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const h = terrainHeight(x, z);
    if (h < 0.4) continue;

    const sx = 0.7 + rng() * 1.8;
    const sy = 0.5 + rng() * 1.2;
    const sz = 0.7 + rng() * 1.7;
    dummy.position.set(x, h + sy * 0.25, z);
    dummy.rotation.set(rng() * 0.5, rng() * TAU, rng() * 0.4);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(placed, dummy.matrix);
    color.setHex(tones[Math.floor(rng() * tones.length)]);
    color.multiplyScalar(0.86 + rng() * 0.26);
    mesh.setColorAt(placed, color);
    placed++;
  }
  mesh.count = placed;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  scene.add(mesh);
  return mesh;
}

function buildGrass(scene) {
  const rng = mulberry32(5150);
  const count = 20000;

  // One tuft: four tapered, bent blades built as an indexed mesh.
  const positions = [];
  const colors = [];
  const indices = [];
  const baseColor = new THREE.Color(0x243f1c);
  const tipColor = new THREE.Color(0x93ab52);
  const col = new THREE.Color();
  const blades = [
    { angle: 0.0, lean: 0.24, height: 0.92, width: 0.085, offset: 0.0 },
    { angle: 2.1, lean: 0.3, height: 0.76, width: 0.08, offset: 0.09 },
    { angle: 4.2, lean: 0.26, height: 0.84, width: 0.08, offset: 0.08 },
    { angle: 5.4, lean: 0.38, height: 0.6, width: 0.07, offset: 0.13 },
  ];
  for (const blade of blades) {
    const dx = Math.cos(blade.angle);
    const dz = Math.sin(blade.angle);
    const sx = -dz;
    const sz = dx;
    const start = positions.length / 3;
    const rows = [
      [0, 0, blade.width, 0],
      [0.55, blade.height * 0.55, blade.width * 0.62, 0.45],
      [1, blade.height, 0, 1],
    ];
    for (const [t, y, w, curve] of rows) {
      const cx = dx * (blade.offset + blade.lean * curve);
      const cz = dz * (blade.offset + blade.lean * curve);
      col.copy(baseColor).lerp(tipColor, Math.pow(t, 0.8));
      if (w > 0) {
        positions.push(cx - sx * w, y, cz - sz * w, cx + sx * w, y, cz + sz * w);
        colors.push(col.r, col.g, col.b, col.r, col.g, col.b);
      } else {
        positions.push(cx, y, cz);
        colors.push(col.r, col.g, col.b);
      }
    }
    // Base pair: start, start + 1. Mid pair: start + 2, start + 3. Tip: start + 4.
    indices.push(start, start + 1, start + 3, start, start + 3, start + 2, start + 2, start + 3, start + 4);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  // Distant tufts fold down to nothing so far grass costs no pixels.
  const wind = { uTime: { value: 0 }, uLodNear: { value: 55 }, uLodFar: { value: 135 } };
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.86,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  // Bend the blade tips back and forth with the wind.
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = wind.uTime;
    shader.uniforms.uLodNear = wind.uLodNear;
    shader.uniforms.uLodFar = wind.uLodFar;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform float uTime;\nuniform float uLodNear;\nuniform float uLodFar;',
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
{
  #ifdef USE_INSTANCING
  float gDist = distance( instanceMatrix[3].xyz, cameraPosition );
  float gKeep = 1.0 - smoothstep( uLodNear, uLodFar, gDist );
  transformed *= gKeep;
  float gPhase = instanceMatrix[3].x * 0.23 + instanceMatrix[3].z * 0.19;
  float gBend = clamp( transformed.y * 1.4, 0.0, 1.0 );
  gBend *= gBend;
  float gSway = sin( uTime * 1.6 + gPhase ) * 0.14 + sin( uTime * 3.3 + gPhase * 2.1 ) * 0.05;
  transformed.x += gSway * gBend;
  transformed.z += gSway * 0.6 * gBend;
  #endif
}`,
      );
  };

  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  const tones = [0x6f8f3f, 0x7d9a45, 0x5c7d38, 0x8aa24c, 0x9a9648];
  const eps = 0.75;

  let placed = 0;
  let attempts = 0;
  while (placed < count && attempts < count * 6) {
    attempts++;
    const angle = rng() * TAU;
    const radius = Math.sqrt(rng()) * 322;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const h = terrainHeight(x, z);
    if (h < 1.8 || h > 21) continue;
    // No grass in the crater or on steep ground.
    if (Math.hypot(x - VOLCANO.x, z - VOLCANO.z) < 24) continue;
    const gx = (terrainHeight(x + eps, z) - terrainHeight(x - eps, z)) / (2 * eps);
    const gz = (terrainHeight(x, z + eps) - terrainHeight(x, z - eps)) / (2 * eps);
    if (gx * gx + gz * gz > 0.36) continue;

    const s = 0.7 + rng() * 0.85;
    dummy.position.set(x, h - 0.04, z);
    dummy.rotation.set(0, rng() * TAU, 0);
    dummy.scale.set(s, s * (0.8 + rng() * 0.45), s);
    dummy.updateMatrix();
    mesh.setMatrixAt(placed, dummy.matrix);
    color.setHex(tones[Math.floor(rng() * tones.length)]);
    color.multiplyScalar(0.82 + rng() * 0.32);
    mesh.setColorAt(placed, color);
    placed++;
  }
  mesh.count = placed;
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  // Thin blades add little to ambient occlusion; leave them out of that pass.
  mesh.userData.noAO = true;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  scene.add(mesh);
  return { mesh, wind, count: placed };
}

function buildClouds(scene) {
  const rng = mulberry32(2024);
  const group = new THREE.Group();
  const cloudMat = new THREE.MeshStandardMaterial({
    color: 0xffd9c8,
    emissive: 0x5a3047,
    emissiveIntensity: 0.55,
    roughness: 1,
    flatShading: true,
    transparent: true,
    opacity: 0.84,
    depthWrite: false,
  });
  const cloudGeo = new THREE.SphereGeometry(1, 8, 6);
  const clouds = [];

  for (let i = 0; i < 18; i++) {
    const cloud = new THREE.Group();
    const angle = rng() * TAU;
    const radius = 95 + rng() * 470;
    cloud.position.set(Math.cos(angle) * radius, 82 + rng() * 42, Math.sin(angle) * radius);
    const blocks = 3 + Math.floor(rng() * 3);
    const baseSize = 6 + rng() * 7;
    for (let b = 0; b < blocks; b++) {
      const mesh = new THREE.Mesh(cloudGeo, cloudMat);
      mesh.position.set((b - (blocks - 1) / 2) * baseSize * 1.05, (rng() - 0.5) * 2.2, (rng() - 0.5) * baseSize * 0.7);
      mesh.scale.set(baseSize * (0.9 + rng() * 0.5), baseSize * (0.36 + rng() * 0.2), baseSize * (0.65 + rng() * 0.35));
      mesh.rotation.y = rng() * TAU;
      cloud.add(mesh);
    }
    cloud.userData.speed = 0.9 + rng() * 2.0;
    group.add(cloud);
    clouds.push(cloud);
  }

  scene.add(group);
  return { group, clouds };
}

function buildVolcano(scene, textures) {
  const vy = terrainHeight(VOLCANO.x, VOLCANO.z);

  const lavaMat = new THREE.MeshStandardMaterial({
    color: 0xff5b1c,
    emissive: 0xffffff,
    emissiveMap: textures.lavaEmissive,
    emissiveIntensity: 3.1,
    normalMap: textures.lavaNormal,
    normalScale: new THREE.Vector2(1.3, 1.3),
    roughnessMap: textures.lavaPbr,
    roughness: 0.42,
    metalness: 0.05,
  });
  const lava = new THREE.Mesh(new THREE.CircleGeometry(9.6, 30), lavaMat);
  lava.rotation.x = -Math.PI / 2;
  lava.position.set(VOLCANO.x, vy + 1.35, VOLCANO.z);
  scene.add(lava);

  const ringMat = new THREE.MeshBasicMaterial({
    color: 0xff8b3d,
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const ringA = new THREE.Mesh(new THREE.TorusGeometry(4.2, 0.16, 6, 40), ringMat);
  const ringB = new THREE.Mesh(new THREE.TorusGeometry(7.0, 0.13, 6, 48), ringMat);
  for (const ring of [ringA, ringB]) {
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(VOLCANO.x, vy + 1.52, VOLCANO.z);
    scene.add(ring);
  }

  // Obsidian fangs around the crater rim.
  const fangMat = new THREE.MeshStandardMaterial({
    color: 0x2c2329,
    emissive: 0x3a1206,
    emissiveIntensity: 0.45,
    normalMap: textures.rockNormal,
    normalScale: new THREE.Vector2(0.9, 0.9),
    aoMap: textures.rockPbr,
    aoMapIntensity: 0.75,
    roughnessMap: textures.rockPbr,
    roughness: 0.8,
    flatShading: true,
  });
  const rng = mulberry32(606);
  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * TAU + rng() * 0.25;
    const r = 11.5 + rng() * 4.5;
    const x = VOLCANO.x + Math.cos(a) * r;
    const z = VOLCANO.z + Math.sin(a) * r;
    const h = 5 + rng() * 6.5;
    const baseY = terrainHeight(x, z);
    const fang = new THREE.Mesh(new THREE.ConeGeometry(1.1 + rng() * 1.2, h, 5), fangMat);
    fang.position.set(x, baseY + h * 0.42, z);
    fang.rotation.y = rng() * TAU;
    fang.rotation.z = (rng() - 0.5) * 0.25;
    fang.castShadow = true;
    scene.add(fang);
  }

  const glowTex = makeGlowTexture([
    [0, 'rgba(255, 200, 120, 0.95)'],
    [0.28, 'rgba(255, 112, 44, 0.65)'],
    [0.62, 'rgba(255, 70, 20, 0.2)'],
    [1, 'rgba(255, 60, 0, 0)'],
  ]);
  const glowMat = new THREE.SpriteMaterial({
    map: glowTex,
    color: 0xffffff,
    transparent: true,
    opacity: 0.7,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  const glow = new THREE.Sprite(glowMat);
  glow.position.set(VOLCANO.x, vy + 6, VOLCANO.z);
  glow.scale.set(34, 22, 1);
  scene.add(glow);

  const light = new THREE.PointLight(0xff5a22, 900, 150, 2);
  light.position.set(VOLCANO.x, vy + 17, VOLCANO.z);
  scene.add(light);

  return { vy, lava, lavaMat, ringA, ringB, ringMat, glow, glowMat, light, fangMat };
}

function buildCrystals(scene) {
  const glowTex = makeGlowTexture([
    [0, 'rgba(255, 246, 214, 1)'],
    [0.22, 'rgba(255, 192, 96, 0.82)'],
    [0.55, 'rgba(255, 120, 32, 0.28)'],
    [1, 'rgba(255, 90, 20, 0)'],
  ]);
  const spriteMat = new THREE.SpriteMaterial({
    map: glowTex,
    transparent: true,
    opacity: 0.92,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0xffc36b,
    transparent: true,
    opacity: 0.8,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xffb55a,
    transparent: true,
    opacity: 0.075,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
  });
  const crystalMat = new THREE.MeshStandardMaterial({
    color: 0xffc56e,
    emissive: 0xff7a1a,
    emissiveIntensity: 2.35,
    roughness: 0.16,
    metalness: 0.35,
    flatShading: true,
  });
  const coreMat = new THREE.MeshBasicMaterial({ color: 0xfff2c8 });

  const crystalGeo = new THREE.OctahedronGeometry(1, 0);
  const ringGeo = new THREE.TorusGeometry(2.1, 0.055, 6, 42);
  const beamGeo = new THREE.CylinderGeometry(0.22, 0.6, 20, 8, 1, true);

  // Offsets are measured from the terrain height, so every crystal hangs in open air.
  const spots = [
    [0, 262, 24],
    [20, 196, 20],
    [-42, 132, 22],
    [58, 68, 24],
    [-104, 12, 22],
    [118, -78, 22],
    [174, 32, 24],
    [-128, -104, 22],
    [-194, 28, 24],
    [-92, 168, 20],
    [128, 196, 22],
    [238, -128, 24],
  ];
  const rng = mulberry32(31415);
  const crystals = [];

  spots.forEach(([sx, sz, lift], index) => {
    const x = sx + (rng() - 0.5) * 10;
    const z = sz + (rng() - 0.5) * 10;
    const ground = Math.max(terrainHeight(x, z), 0.5);
    const baseY = ground + lift;

    const group = new THREE.Group();
    group.position.set(x, baseY, z);

    const crystal = new THREE.Mesh(crystalGeo, crystalMat);
    crystal.scale.set(0.86, 1.9, 0.86);
    crystal.castShadow = true;
    group.add(crystal);

    const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.45, 0), coreMat);
    core.scale.set(0.8, 1.9, 0.8);
    group.add(core);

    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    group.add(ring);

    const ring2 = new THREE.Mesh(ringGeo, ringMat);
    ring2.scale.setScalar(0.72);
    ring2.rotation.set(Math.PI / 2.6, 0.3, 0);
    group.add(ring2);

    const sprite = new THREE.Sprite(spriteMat);
    sprite.scale.set(8.8, 8.8, 1);
    group.add(sprite);

    const pillar = new THREE.Mesh(beamGeo, beamMat);
    pillar.position.y = 10;
    group.add(pillar);

    scene.add(group);
    crystals.push({
      group,
      crystal,
      core,
      ring,
      ring2,
      baseY,
      phase: index * 1.71 + rng() * 2,
      collected: false,
      x,
      z,
    });
  });

  return crystals;
}

function buildBeacons(scene, textures) {
  const glowTex = makeGlowTexture([
    [0, 'rgba(240, 220, 255, 1)'],
    [0.22, 'rgba(180, 102, 255, 0.8)'],
    [0.55, 'rgba(115, 48, 230, 0.28)'],
    [1, 'rgba(80, 20, 200, 0)'],
  ]);
  const amberTex = makeGlowTexture([
    [0, 'rgba(255, 236, 190, 1)'],
    [0.25, 'rgba(255, 160, 64, 0.78)'],
    [0.6, 'rgba(255, 92, 24, 0.25)'],
    [1, 'rgba(255, 70, 10, 0)'],
  ]);

  const orbGeo = new THREE.IcosahedronGeometry(1.55, 1);
  const ringGeos = [new THREE.TorusGeometry(2.6, 0.075, 6, 48), new THREE.TorusGeometry(2.05, 0.05, 6, 40)];
  const ringMatProto = new THREE.MeshBasicMaterial({
    color: 0xc48bff,
    transparent: true,
    opacity: 0.86,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const beamGeo = new THREE.CylinderGeometry(0.32, 1.35, 44, 10, 1, true);
  const beamMatProto = new THREE.MeshBasicMaterial({
    color: 0xa45cff,
    transparent: true,
    opacity: 0.13,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
  });
  const orbMatProto = new THREE.MeshStandardMaterial({
    color: 0x6a2fb5,
    emissive: 0xa64bff,
    emissiveIntensity: 2.6,
    roughness: 0.2,
    metalness: 0.3,
    flatShading: true,
  });
  const towerGeo = new THREE.CylinderGeometry(2.0, 3.25, 8.2, 6);
  const platformGeo = new THREE.CylinderGeometry(4.15, 4.8, 0.9, 6);
  const collarGeo = new THREE.CylinderGeometry(2.55, 2.0, 0.7, 6);
  const runeGeo = new THREE.TorusGeometry(2.7, 0.075, 5, 30);
  const obeliskGeo = new THREE.CylinderGeometry(0.24, 0.62, 1, 5);

  const spots = [
    [-64, 236],
    [78, 152],
    [-116, 64],
    [36, -58],
    [150, -164],
    [-196, -34],
  ];

  const beacons = [];
  spots.forEach(([x, z], index) => {
    const ground = terrainHeight(x, z);
    const baseY = Math.max(ground, 0.35) - 0.25;

    const group = new THREE.Group();
    group.position.set(x, baseY, z);

    const stoneMat = new THREE.MeshStandardMaterial({
      color: 0x2c263b,
      emissive: 0x140a26,
      emissiveIntensity: 0.35,
      normalMap: textures.rockNormal,
      normalScale: new THREE.Vector2(0.8, 0.8),
      aoMap: textures.rockPbr,
      aoMapIntensity: 0.8,
      roughnessMap: textures.rockPbr,
      roughness: 0.84,
      metalness: 0.14,
      flatShading: true,
    });
    const runeMat = new THREE.MeshBasicMaterial({
      color: 0xb26bff,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const orbMat = orbMatProto.clone();
    const ringMat = ringMatProto.clone();
    const beamMat = beamMatProto.clone();

    const platform = new THREE.Mesh(platformGeo, stoneMat);
    platform.position.y = 0.45;
    platform.castShadow = true;
    platform.receiveShadow = true;
    group.add(platform);

    const tower = new THREE.Mesh(towerGeo, stoneMat);
    tower.position.y = 4.55;
    tower.castShadow = true;
    tower.receiveShadow = true;
    group.add(tower);

    const collar = new THREE.Mesh(collarGeo, stoneMat);
    collar.position.y = 8.5;
    collar.castShadow = true;
    group.add(collar);

    const runeA = new THREE.Mesh(runeGeo, runeMat);
    runeA.rotation.x = Math.PI / 2;
    runeA.position.y = 4.0;
    group.add(runeA);
    const runeB = new THREE.Mesh(runeGeo, runeMat);
    runeB.rotation.x = Math.PI / 2;
    runeB.position.y = 7.0;
    runeB.scale.setScalar(0.9);
    group.add(runeB);

    const rng = mulberry32(500 + index * 17);
    for (let o = 0; o < 3; o++) {
      const a = rng() * TAU;
      const r = 5.5 + rng() * 0.7;
      const h = 2.4 + rng() * 2.2;
      const obelisk = new THREE.Mesh(obeliskGeo, stoneMat);
      obelisk.scale.set(1, h, 1);
      obelisk.position.set(Math.cos(a) * r, h * 0.5 - 0.15, Math.sin(a) * r);
      obelisk.rotation.y = rng() * TAU;
      obelisk.rotation.z = -Math.cos(a) * 0.18;
      obelisk.rotation.x = Math.sin(a) * 0.18;
      obelisk.castShadow = true;
      group.add(obelisk);
    }

    // Floating orb assembly.
    const orbGroup = new THREE.Group();
    orbGroup.position.y = 10.5;
    group.add(orbGroup);

    const orb = new THREE.Mesh(orbGeo, orbMat);
    orb.castShadow = false;
    orbGroup.add(orb);

    const ring1 = new THREE.Mesh(ringGeos[0], ringMat);
    ring1.rotation.x = Math.PI / 2.35;
    orbGroup.add(ring1);
    const ring2 = new THREE.Mesh(ringGeos[1], ringMat);
    ring2.rotation.set(-Math.PI / 3, 0.6, 0.2);
    orbGroup.add(ring2);

    const orbSpriteMat = new THREE.SpriteMaterial({
      map: glowTex,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    const orbSprite = new THREE.Sprite(orbSpriteMat);
    orbSprite.scale.set(11, 11, 1);
    orbGroup.add(orbSprite);

    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.position.y = 10.5 + 22;
    group.add(beam);

    // Warm afterglow that appears once the beacon is burned.
    const afterglowMat = new THREE.SpriteMaterial({
      map: amberTex,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    const afterglow = new THREE.Sprite(afterglowMat);
    afterglow.position.y = 9.6;
    afterglow.scale.set(13, 10, 1);
    afterglow.visible = false;
    group.add(afterglow);

    scene.add(group);
    beacons.push({
      group,
      orbGroup,
      orb,
      orbMat,
      ring1,
      ring2,
      ringMat,
      orbSprite,
      orbSpriteMat,
      beam,
      beamMat,
      stoneMat,
      runeMat,
      afterglow,
      afterglowMat,
      baseY,
      phase: index * 1.37,
      heat: 0,
      heatSpark: 0,
      burned: false,
      emberTimer: 0,
      x,
      z,
    });
  });

  return beacons;
}

export function createWorld(scene, renderer) {
  const sunDir = new THREE.Vector3(-0.42, 0.2, -0.9).normalize();
  // Density is the mist at sea level; the shader fades it with height.
  scene.fog = new THREE.FogExp2(0xd98a6c, 0.0022);
  scene.background = new THREE.Color(0x241629);

  const sky = buildSky(scene, sunDir);

  // Lighting: a low, warm sun, a cool sky fill, and a gentle rim light.
  const hemi = new THREE.HemisphereLight(0x94a8ff, 0x5a2f24, 1.2);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xffb27a, 2.55);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -72;
  sun.shadow.camera.right = 72;
  sun.shadow.camera.top = 72;
  sun.shadow.camera.bottom = -72;
  sun.shadow.camera.near = 20;
  sun.shadow.camera.far = 380;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.6;
  // Wider sample disc for soft shadow edges. Above ~5 the 5-tap filter
  // starts to show a dotted pattern, so this is the clean limit here.
  sun.shadow.radius = 5;
  scene.add(sun);
  const sunTarget = new THREE.Object3D();
  scene.add(sunTarget);
  sun.target = sunTarget;

  const rim = new THREE.DirectionalLight(0x7fa2ff, 0.55);
  rim.position.set(80, 60, 90);
  scene.add(rim);

  const anisotropy = renderer?.capabilities?.getMaxAnisotropy?.() ?? 4;
  const textures = getProceduralTextures(anisotropy);

  // Water.
  const waterTexture = makeWaterTexture();
  const waterNormalTexture = textures.waterNormal;
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(3400, 3400),
    new THREE.MeshStandardMaterial({
      map: waterTexture,
      normalMap: waterNormalTexture,
      normalScale: new THREE.Vector2(1.0, 1.0),
      roughnessMap: textures.waterPbr,
      color: 0xffffff,
      roughness: 0.3,
      metalness: 0.15,
      envMapIntensity: 1.25,
      transparent: true,
      opacity: 0.95,
    }),
  );
  water.rotation.x = -Math.PI / 2;
  water.position.y = 0;
  scene.add(water);

  const terrain = buildTerrain(scene, textures);
  buildTrees(scene, textures);
  buildRocks(scene, textures);
  const grass = buildGrass(scene);
  const clouds = buildClouds(scene);
  const volcano = buildVolcano(scene, textures);
  const crystals = buildCrystals(scene);
  const beacons = buildBeacons(scene, textures);
  const village = buildVillage(scene, textures);

  const world = {
    sky,
    sun,
    sunTarget,
    sunDir,
    hemi,
    rim,
    water,
    waterTexture,
    waterNormalTexture,
    terrain,
    grass,
    clouds,
    volcano,
    crystals,
    beacons,
    village,
    crystalTotal: crystals.length,
    beaconTotal: beacons.length,
    ambientTimer: 0,
    elapsed: 0,

    updateSun(focus) {
      sunTarget.position.copy(focus);
      sunTarget.updateMatrixWorld();
      sun.position.copy(focus).addScaledVector(sunDir, 200);
    },

    collectCrystal(crystal) {
      if (crystal.collected) return;
      crystal.collected = true;
      crystal.group.visible = false;
    },

    burnBeacon(beacon) {
      if (beacon.burned) return;
      beacon.burned = true;
      beacon.heat = 1;
      beacon.orbGroup.visible = false;
      beacon.beam.visible = false;
      beacon.afterglow.visible = true;
      beacon.stoneMat.color.setHex(0x3b2a2a);
      beacon.stoneMat.emissive.setHex(0x7c2b0c);
      beacon.stoneMat.emissiveIntensity = 0.6;
      beacon.runeMat.color.setHex(0xff9340);
      beacon.emberTimer = 0;
    },

    burnHouse(house) {
      village.burnHouse(house);
    },

    killAnimal(animal) {
      village.killAnimal(animal);
    },

    reset() {
      village.reset();
      for (const crystal of crystals) {
        crystal.collected = false;
        crystal.group.visible = true;
        crystal.group.scale.setScalar(1);
      }
      for (const beacon of beacons) {
        beacon.burned = false;
        beacon.heat = 0;
        beacon.heatSpark = 0;
        beacon.emberTimer = 0;
        beacon.orbGroup.visible = true;
        beacon.orbGroup.scale.setScalar(1);
        beacon.beam.visible = true;
        beacon.afterglow.visible = false;
        beacon.orbMat.emissiveIntensity = 2.6;
        beacon.stoneMat.color.setHex(0x2c263b);
        beacon.stoneMat.emissive.setHex(0x140a26);
        beacon.stoneMat.emissiveIntensity = 0.35;
        beacon.runeMat.color.setHex(0xb26bff);
      }
    },
  };

  return world;
}

/**
 * Run ambient world animation: water drift, clouds, crystal bob, beacon orbs,
 * volcano glow, and lazy embers over the volcano and burned beacons.
 */
export function updateWorld(world, dt, time, particles, camera) {
  // Sky follows the camera so the horizon stays at infinity.
  if (camera) world.sky.position.copy(camera.position);
  world.sky.material.uniforms.uTime.value = time;

  world.waterTexture.offset.x = (world.waterTexture.offset.x + dt * 0.0045) % 1;
  world.waterTexture.offset.y = (world.waterTexture.offset.y + dt * 0.0028) % 1;
  world.waterNormalTexture.offset.x = (world.waterNormalTexture.offset.x - dt * 0.007) % 1;
  world.waterNormalTexture.offset.y = (world.waterNormalTexture.offset.y + dt * 0.004) % 1;
  world.water.position.y = Math.sin(time * 0.55) * 0.1;

  // Grass sway.
  world.grass.wind.uTime.value = time;

  // Lava normals churn slowly across the crater floor.
  const lavaNormal = world.volcano.lavaMat.normalMap;
  lavaNormal.offset.x = (lavaNormal.offset.x + dt * 0.02) % 1;
  lavaNormal.offset.y = (lavaNormal.offset.y + dt * 0.013) % 1;
  const lavaEmissive = world.volcano.lavaMat.emissiveMap;
  lavaEmissive.offset.x = (lavaEmissive.offset.x + dt * 0.015) % 1;
  lavaEmissive.offset.y = (lavaEmissive.offset.y - dt * 0.009) % 1;

  // Clouds drift slowly and wrap around.
  for (const cloud of world.clouds.clouds) {
    cloud.position.x += cloud.userData.speed * dt;
    if (cloud.position.x > 640) cloud.position.x = -640;
  }

  // Floating crystals.
  for (const crystal of world.crystals) {
    if (crystal.collected) continue;
    const t = time * 1.65 + crystal.phase;
    crystal.group.position.y = crystal.baseY + Math.sin(t) * 0.75;
    crystal.group.rotation.y = time * 0.8 + crystal.phase;
    crystal.core.rotation.y = -time * 1.4;
    crystal.ring.rotation.z = time * 1.15 + crystal.phase;
    crystal.ring2.rotation.z = -time * 1.45 + crystal.phase;
    const pulse = 1 + Math.sin(t * 1.7) * 0.045;
    crystal.crystal.scale.set(0.86 * pulse, 1.9 * pulse, 0.86 * pulse);
  }

  // Beacon orbs and beams.
  for (const beacon of world.beacons) {
    if (!beacon.burned) {
      const t = time * 1.4 + beacon.phase;
      beacon.orbGroup.position.y = 10.5 + Math.sin(t) * 0.45;
      beacon.orbGroup.rotation.y = time * 0.45 + beacon.phase;
      beacon.ring1.rotation.z = time * 0.8 + beacon.phase;
      beacon.ring2.rotation.z = -time * 1.05;
      const charge = clamp(beacon.heat / 0.8, 0, 1.3);
      const orbScale = 1 + charge * 0.42 + Math.sin(time * 5 + beacon.phase) * (0.03 + charge * 0.06);
      beacon.orb.scale.setScalar(orbScale);
      beacon.orbMat.emissiveIntensity = 2.4 + Math.sin(time * 2.2 + beacon.phase) * 0.5 + charge * 4.0;
      beacon.ringMat.opacity = 0.78 + Math.sin(t * 2.1) * 0.12;
      beacon.beamMat.opacity = 0.105 + Math.sin(time * 1.7 + beacon.phase) * 0.03 + charge * 0.11;
      beacon.orbSpriteMat.opacity = 0.82 + Math.sin(t * 1.9) * 0.1 + charge * 0.15;
    } else {
      const pulse = 0.5 + 0.5 * Math.sin(time * 5.2 + beacon.phase);
      beacon.afterglowMat.opacity = 0.45 + pulse * 0.35;
      beacon.afterglow.scale.set(12 + pulse * 2.5, 9.5 + pulse * 2, 1);

      // Small rising embers from the burnt beacon.
      beacon.emberTimer -= dt;
      if (beacon.emberTimer <= 0) {
        beacon.emberTimer = 0.2 + Math.random() * 0.3;
        const angle = Math.random() * TAU;
        const radius = Math.random() * 1.6;
        particles.spawn({
          position: {
            x: beacon.x + Math.cos(angle) * radius,
            y: beacon.baseY + 9.3 + Math.random() * 1.2,
            z: beacon.z + Math.sin(angle) * radius,
          },
          velocity: {
            x: (Math.random() - 0.5) * 2.2,
            y: 2.8 + Math.random() * 3.5,
            z: (Math.random() - 0.5) * 2.2,
          },
          color: Math.random() < 0.5 ? [1.0, 0.45, 0.12] : [1.0, 0.72, 0.3],
          size: 0.9 + Math.random() * 1.0,
          life: 1.2 + Math.random() * 1.4,
          gravity: 1.2,
          drag: 0.35,
        });
      }
    }
  }

  // Village: burning houses and grazing sheep.
  updateVillage(world.village, dt, time, particles);

  // Volcano: pulsing lava light and rising embers.
  const v = world.volcano;
  const pulse = 0.5 + 0.5 * Math.sin(time * 1.8);
  v.lavaMat.emissiveIntensity = 2.8 + pulse * 0.9;
  v.light.intensity = 820 + pulse * 220;
  v.ringMat.opacity = 0.42 + pulse * 0.24;
  v.glowMat.opacity = 0.6 + pulse * 0.16;

  world.ambientTimer -= dt;
  if (world.ambientTimer <= 0) {
    world.ambientTimer = 0.08 + Math.random() * 0.08;
    const angle = Math.random() * TAU;
    const radius = Math.sqrt(Math.random()) * 8.5;
    particles.spawn({
      position: {
        x: VOLCANO.x + Math.cos(angle) * radius,
        y: v.vy + 2.0 + Math.random() * 1.5,
        z: VOLCANO.z + Math.sin(angle) * radius,
      },
      velocity: {
        x: (Math.random() - 0.5) * 2.6,
        y: 5 + Math.random() * 7,
        z: (Math.random() - 0.5) * 2.6,
      },
      color: Math.random() < 0.6 ? [1.0, 0.42, 0.1] : [1.0, 0.68, 0.26],
      size: 1.0 + Math.random() * 1.5,
      life: 1.8 + Math.random() * 2.2,
      gravity: 1.4,
      drag: 0.3,
    });
  }
}
