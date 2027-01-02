import * as THREE from 'three';
import './style.css';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { createWorld, updateWorld, createEnvironmentTexture } from './world.js';
import { AmbientOcclusionPass } from './ambientOcclusion.js';
import { GodRaysPass } from './godRays.js';
import { createDragon, updateDragon } from './dragon.js';
import { ParticleSystem } from './particles.js';
import { GameAudio } from './audio.js';
import { registerSW } from 'virtual:pwa-register';
import {
  TAU,
  terrainHeight,
  clamp,
  lerp,
  damp,
  smoothstep,
  angleDelta,
  angleLerp,
} from './noise.js';

/* ------------------------------------------------------------------ Boot */

const bootStart = performance.now();
let bootEnvMs = 0;
let bootWorldMs = 0;
let bootFirstFrameMs = 0;

/* -------------------------------------------------------- Tone mapping setup */

// Filmic tone mapping (the Uncharted 2 curve by John Hable). Three.js 0.188
// has no built-in FilmicToneMapping, so the curve replaces the custom tone
// mapper in the shader chunk. The renderer uses CustomToneMapping, and the
// output pass calls CustomToneMapping() with the result on screen.
function installFilmicToneMapping() {
  const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
  const marker = 'vec3 CustomToneMapping( vec3 color ) { return color; }';
  if (!chunk.includes(marker)) return;
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(
    marker,
    /* glsl */ `
vec3 Uncharted2Tonemap( vec3 x ) {
	float A = 0.15;
	float B = 0.50;
	float C = 0.10;
	float D = 0.20;
	float E = 0.02;
	float F = 0.30;
	return ( ( x * ( A * x + C * B ) + D * E ) / ( x * ( A * x + B ) + D * F ) ) - E / F;
}

vec3 CustomToneMapping( vec3 color ) {
	color *= toneMappingExposure;
	color = Uncharted2Tonemap( color );
	vec3 whiteScale = 1.0 / Uncharted2Tonemap( vec3( 11.2 ) );
	return saturate( color * whiteScale );
}`,
  );
}

installFilmicToneMapping();

/* ------------------------------------------------------------------ Config */

const START = { x: 0, z: 322 };
const START_Y = Math.max(terrainHeight(START.x, START.z), 0) + 46;
const BASE_SPEED = 36;
const SURGE_SPEED = 58;
const MIN_SPEED_CAP = 22;
const MAX_SPEED_CAP = 72;
const PITCH_LIMIT = 0.82;
const BOUNDARY = 438;
const HARD_BOUNDARY = BOUNDARY + 26;
const CRYSTAL_PICKUP = 9.5;
const MAX_ENERGY = 100;
const FIRE_DRAIN = 19;
const FIRE_REGEN = 11;
const BEACON_RANGE = 60;
const BEACON_CONE = 0.5;
const BEACON_BURN_TIME = 0.75;
const HOUSE_RANGE = 62;
const HOUSE_CONE = 0.45;
const HOUSE_BURN_TIME = 1.1;
const ANIMAL_RANGE = 44;
const ANIMAL_CONE = 0.6;
const ANIMAL_KILL_TIME = 0.25;
const MAP_WORLD_RADIUS = 450;

const AMBER_PALETTE = [
  [1.0, 0.86, 0.5],
  [1.0, 0.64, 0.24],
  [1.0, 0.44, 0.12],
  [1.0, 0.96, 0.84],
];
const VIOLET_PALETTE = [
  [0.78, 0.52, 1.0],
  [1.0, 0.46, 0.86],
  [1.0, 0.68, 0.38],
  [1.0, 0.94, 0.86],
];

/* --------------------------------------------------------------------- DOM */

const ui = {
  app: document.getElementById('app'),
  fxFire: document.getElementById('fx-fire'),
  loading: document.getElementById('loading'),
  hud: document.getElementById('hud'),
  overlay: document.getElementById('overlay'),
  startScreen: document.getElementById('start-screen'),
  pauseScreen: document.getElementById('pause-screen'),
  completeScreen: document.getElementById('complete-screen'),
  startButton: document.getElementById('start-button'),
  installButton: document.getElementById('install-button'),
  touchControls: document.getElementById('touch-controls'),
  muteButton: document.getElementById('mute-btn'),
  pauseButton: document.getElementById('pause-btn'),
  resumeButton: document.getElementById('resume-button'),
  restartButton: document.getElementById('restart-button'),
  keepFlyingButton: document.getElementById('keep-flying-button'),
  flyAgainButton: document.getElementById('fly-again-button'),
  crystalCount: document.getElementById('crystal-count'),
  crystalBar: document.getElementById('crystal-bar'),
  beaconCount: document.getElementById('beacon-count'),
  beaconBar: document.getElementById('beacon-bar'),
  speedValue: document.getElementById('speed-value'),
  altitudeValue: document.getElementById('altitude-value'),
  timeValue: document.getElementById('time-value'),
  energyPct: document.getElementById('energy-pct'),
  energyFill: document.getElementById('energy-fill'),
  breathPanel: document.querySelector('.breath-panel'),
  minimap: document.getElementById('minimap'),
  toast: document.getElementById('toast'),
  statTime: document.getElementById('stat-time'),
  statCrystals: document.getElementById('stat-crystals'),
  statBeacons: document.getElementById('stat-beacons'),
  statSpeed: document.getElementById('stat-speed'),
};

/* ------------------------------------------------------------------ Renderer */

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.CustomToneMapping;
// The filmic curve needs more exposure than ACES to reach the same midtones.
renderer.toneMappingExposure = 2.6;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.domElement.id = 'game-canvas';
ui.app.insertBefore(renderer.domElement, ui.app.firstChild);

const scene = new THREE.Scene();
// Sky-based environment map for PBR reflections on metal, water and crystals.
scene.environment = createEnvironmentTexture(renderer);
scene.environmentIntensity = 0.5;
bootEnvMs = performance.now() - bootStart;
const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 4000);

const particles = new ParticleSystem(scene, 1800);
const world = createWorld(scene, renderer);
const dragon = createDragon();
scene.add(dragon.group);
const audio = new GameAudio();
bootWorldMs = performance.now() - bootStart;

/* ------------------------------------------------------------ Post-processing */

// Render the scene into a multisampled HDR buffer, apply ambient occlusion,
// then tone-map to the screen.
const composerTarget = new THREE.WebGLRenderTarget(1, 1, {
  type: THREE.HalfFloatType,
  samples: Math.min(4, renderer.capabilities.maxSamples || 0),
});
const composer = new EffectComposer(renderer, composerTarget);
composer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
composer.setSize(window.innerWidth, window.innerHeight);
composer.addPass(new RenderPass(scene, camera));
const aoPass = new AmbientOcclusionPass(scene, camera, window.innerWidth, window.innerHeight);
composer.addPass(aoPass);
const godRaysPass = new GodRaysPass(
  camera,
  world.sunDir,
  aoPass.normalTarget.depthTexture,
  window.innerWidth,
  window.innerHeight,
);
composer.addPass(godRaysPass);
composer.addPass(new OutputPass());

/* ----------------------------------------------------------------- Quality */

// Three quality tiers. The game starts on a guess for the device and steps down
// automatically when frames are slow, so weak GPUs stay smooth.
const QUALITY_TIERS = [
  { name: 'low', maxRatio: 1, minRatio: 0.7, scale: 0.8, ao: false, godRays: false, samples: 0, grassNear: 18, grassFar: 48 },
  { name: 'medium', maxRatio: 1.25, minRatio: 0.85, scale: 1, ao: true, godRays: true, samples: 2, grassNear: 38, grassFar: 92 },
  { name: 'high', maxRatio: 2, minRatio: 1, scale: 1, ao: true, godRays: true, samples: 4, grassNear: 55, grassFar: 135 },
];

let qualityIndex = 2;
let qualityLocked = false;

function currentPixelRatio() {
  const tier = QUALITY_TIERS[qualityIndex];
  const dpr = window.devicePixelRatio || 1;
  return clamp(dpr * tier.scale, tier.minRatio, tier.maxRatio);
}

function applyQuality(index) {
  qualityIndex = clamp(index, 0, QUALITY_TIERS.length - 1);
  const tier = QUALITY_TIERS[qualityIndex];
  const ratio = currentPixelRatio();
  renderer.setPixelRatio(ratio);
  composer.setPixelRatio(ratio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  aoPass.enabled = tier.ao;
  godRaysPass.enabled = tier.godRays;
  for (const target of [composer.renderTarget1, composer.renderTarget2]) {
    if (target.samples !== tier.samples) {
      target.samples = tier.samples;
      target.dispose();
    }
  }
  world.grass.wind.uLodNear.value = tier.grassNear;
  world.grass.wind.uLodFar.value = tier.grassFar;
}

function guessQuality() {
  let gpu = '';
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
  } catch {
    /* The GPU name is optional. */
  }
  // Software renderers and older integrated graphics need the low tier from
  // the first frame; the adaptive step would take a few seconds to get there.
  if (/swiftshader|llvmpipe|software|basic render/i.test(gpu)) return 0;
  if (/intel.*(hd|uhd) graphics/i.test(gpu)) return 0;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory || 4;
  if (coarse || cores <= 4 || memory <= 4) return 1;
  return 2;
}

applyQuality(guessQuality());

// Watch real frame times and step down when the device cannot hold a smooth
// frame rate. The first moments after load are skipped (shader warm-up).
let perfLast = performance.now();
let perfStart = perfLast + 1200;
let perfFrames = 0;
let perfTotal = 0;

function watchFrameTime(now) {
  const raw = now - perfLast;
  perfLast = now;
  if (qualityLocked || now < perfStart) return;
  perfFrames += 1;
  perfTotal += raw;
  if (perfTotal < 1500 || perfFrames < 12) return;
  const avg = perfTotal / perfFrames;
  perfFrames = 0;
  perfTotal = 0;
  if (avg > 28 && qualityIndex > 0) {
    applyQuality(qualityIndex - 1);
    perfStart = now + 900;
  }
}

/* --------------------------------------------------------------- Game state */

const state = {
  mode: 'menu',
  pos: new THREE.Vector3(START.x, START_Y, START.z),
  yaw: 0,
  pitch: 0.02,
  roll: 0,
  speed: BASE_SPEED,
  energy: MAX_ENERGY,
  energyLocked: false,
  firing: false,
  boosting: false,
  crystals: 0,
  beacons: 0,
  playTime: 0,
  topSpeed: 0,
  fireAcc: 0,
  regenDelay: 0,
  energyWarned: false,
  boundaryWarned: false,
  finishing: false,
  completeTimer: 0,
  completed: false,
  inputClimb: 0,
  inputTurn: 0,
  shake: 0,
  fx: 0,
  camLook: new THREE.Vector3(),
  orbitAngle: 0,
};

const keys = new Set();

/* --------------------------------------------------------------- Temp data */

const gForward = new THREE.Vector3();
const gMouth = new THREE.Vector3();
const gTarget = new THREE.Vector3();
const gDir = new THREE.Vector3();
const gOrigin = new THREE.Vector3();
const gVel = new THREE.Vector3();
const camIdealPos = new THREE.Vector3();
const camIdealLook = new THREE.Vector3();
const tmpPos = new THREE.Vector3();
const tmpLook = new THREE.Vector3();
const tmpVel = { x: 0, y: 0, z: 0 };

let elapsed = 0;
let hasRendered = false;
let toastTimeout = null;
let lastMinimapDraw = -1;

/* ----------------------------------------------------------------- Helpers */

function setText(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

function blurActive() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function getForward(yaw, pitch, target) {
  const cp = Math.cos(pitch);
  return target.set(-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp);
}

const MAP = { cx: 90, cy: 90, radius: 81 };

function buildMapBackground() {
  const canvas = document.createElement('canvas');
  canvas.width = 360;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0a202c';
  ctx.fillRect(0, 0, 360, 360);

  const cells = 108;
  const cs = 360 / cells;
  for (let gy = 0; gy < cells; gy++) {
    for (let gx = 0; gx < cells; gx++) {
      const x = ((gx + 0.5) / cells * 2 - 1) * MAP_WORLD_RADIUS;
      const z = ((gy + 0.5) / cells * 2 - 1) * MAP_WORLD_RADIUS;
      const h = terrainHeight(x, z);
      let color;
      if (h <= 0) {
        color = h > -7 ? '#133f50' : h > -14 ? '#0f2f3f' : '#0b2332';
      } else if (h < 2.2) {
        color = '#c09e67';
      } else if (h < 9) {
        color = '#567544';
      } else if (h < 19) {
        color = '#3f5f3c';
      } else if (h < 29) {
        color = '#74635a';
      } else if (h < 40) {
        color = '#9c8877';
      } else {
        color = '#d2c4b6';
      }
      ctx.fillStyle = color;
      ctx.fillRect(gx * cs, gy * cs, cs + 0.6, cs + 0.6);
    }
  }

  // Emberpeak on the map.
  const vx = 180 + (-20 / MAP_WORLD_RADIUS) * 180;
  const vy = 180 + (-50 / MAP_WORLD_RADIUS) * 180;
  ctx.fillStyle = 'rgba(255, 112, 42, 0.75)';
  ctx.beginPath();
  ctx.arc(vx, vy, 3.2, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = 'rgba(36, 24, 28, 0.55)';
  ctx.lineWidth = 1;
  ctx.stroke();
  return canvas;
}

const mapBg = buildMapBackground();
const mapCtx = ui.minimap.getContext('2d');

function drawMinimap(time) {
  const ctx = mapCtx;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, 180, 180);

  ctx.save();
  ctx.beginPath();
  ctx.arc(MAP.cx, MAP.cy, 84, 0, TAU);
  ctx.clip();
  ctx.drawImage(mapBg, 0, 0, 180, 180);

  // Soft darkening ring so markers stay readable.
  const shade = ctx.createRadialGradient(90, 90, 48, 90, 90, 86);
  shade.addColorStop(0, 'rgba(6, 12, 20, 0)');
  shade.addColorStop(1, 'rgba(6, 12, 20, 0.45)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, 180, 180);

  // Crystals.
  ctx.shadowColor = '#ffad4d';
  ctx.shadowBlur = 7;
  for (const crystal of world.crystals) {
    if (crystal.collected) continue;
    const mx = MAP.cx + (crystal.x / MAP_WORLD_RADIUS) * MAP.radius;
    const my = MAP.cy + (crystal.z / MAP_WORLD_RADIUS) * MAP.radius;
    ctx.fillStyle = '#ffd17d';
    ctx.beginPath();
    ctx.arc(mx, my, 2.35, 0, TAU);
    ctx.fill();
  }

  // Beacons.
  ctx.shadowColor = '#a45cff';
  ctx.shadowBlur = 8;
  for (const beacon of world.beacons) {
    if (beacon.burned) continue;
    const mx = MAP.cx + (beacon.x / MAP_WORLD_RADIUS) * MAP.radius;
    const my = MAP.cy + (beacon.z / MAP_WORLD_RADIUS) * MAP.radius;
    const hot = beacon.heat > 0.05;
    ctx.fillStyle = hot ? '#ffe0c0' : '#d09bff';
    ctx.beginPath();
    ctx.arc(mx, my, 3.0 + Math.sin(time * 4.2 + beacon.phase) * 0.45, 0, TAU);
    ctx.fill();
  }
  ctx.shadowBlur = 0;

  // Player marker, clamped to the map rim if needed.
  let dx = (state.pos.x / MAP_WORLD_RADIUS) * MAP.radius;
  let dy = (state.pos.z / MAP_WORLD_RADIUS) * MAP.radius;
  const len = Math.hypot(dx, dy);
  const maxR = MAP.radius - 5;
  if (len > maxR) {
    dx *= maxR / len;
    dy *= maxR / len;
  }

  ctx.save();
  ctx.translate(MAP.cx + dx, MAP.cy + dy);
  ctx.rotate(-state.yaw);

  const coneGrad = ctx.createLinearGradient(0, 0, 0, -30);
  coneGrad.addColorStop(0, 'rgba(255, 226, 180, 0.3)');
  coneGrad.addColorStop(1, 'rgba(255, 226, 180, 0)');
  ctx.fillStyle = coneGrad;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-13, -28);
  ctx.lineTo(13, -28);
  ctx.closePath();
  ctx.fill();

  ctx.shadowColor = 'rgba(255, 180, 90, 0.9)';
  ctx.shadowBlur = 7;
  ctx.fillStyle = '#fff3dc';
  ctx.strokeStyle = '#2b170d';
  ctx.lineWidth = 1.2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(0, -7.5);
  ctx.lineTo(5.6, 5.6);
  ctx.lineTo(0, 2.6);
  ctx.lineTo(-5.6, 5.6);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  ctx.restore();

  // Outer rim.
  ctx.beginPath();
  ctx.arc(MAP.cx, MAP.cy, 84.2, 0, TAU);
  ctx.strokeStyle = 'rgba(255, 220, 170, 0.32)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

/* -------------------------------------------------------------------- Toast */

function showToast(message, tone = 'amber') {
  ui.toast.textContent = message;
  ui.toast.dataset.tone = tone;
  ui.toast.classList.add('show');
  window.clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => ui.toast.classList.remove('show'), 2800);
}

/* ------------------------------------------------------------------ Screens */

const screens = {
  start: ui.startScreen,
  pause: ui.pauseScreen,
  complete: ui.completeScreen,
};

function showOnlyScreen(active) {
  for (const key of Object.keys(screens)) {
    screens[key].classList.toggle('hidden', key !== active);
  }
}

function syncMuteButton() {
  ui.muteButton.classList.toggle('muted', audio.muted);
  ui.muteButton.setAttribute('aria-label', audio.muted ? 'Unmute sound' : 'Mute sound');
  ui.muteButton.title = audio.muted ? 'Sound off (M)' : 'Sound on (M)';
}

function toggleMute() {
  audio.toggleMute();
  syncMuteButton();
  if (state.mode !== 'menu') showToast(audio.muted ? 'Sound muted.' : 'Sound on.', 'mist');
}

/* ---------------------------------------------------------------- Particles */

function syncParticleScale() {
  particles.setViewport(renderer.domElement.height, camera.fov);
}

function spawnBurst(origin, palette, count, options = {}) {
  const {
    speedMin = 4,
    speedMax = 14,
    sizeMin = 0.45,
    sizeMax = 1.1,
    lifeMin = 0.5,
    lifeMax = 1.1,
    gravity = 1.2,
    drag = 0.8,
    upBias = 0.6,
  } = options;

  for (let i = 0; i < count; i++) {
    const theta = Math.random() * TAU;
    const z = Math.random() * 2 - 1;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const dx = r * Math.cos(theta);
    const dy = z;
    const dz = r * Math.sin(theta);
    const speed = lerp(speedMin, speedMax, Math.pow(Math.random(), 1.3));
    particles.spawn({
      position: {
        x: origin.x + dx * 0.35,
        y: origin.y + dy * 0.35,
        z: origin.z + dz * 0.35,
      },
      velocity: {
        x: dx * speed,
        y: dy * speed + upBias,
        z: dz * speed,
      },
      color: palette[Math.floor(Math.random() * palette.length)],
      size: lerp(sizeMin, sizeMax, Math.random()),
      life: lerp(lifeMin, lifeMax, Math.random()),
      gravity,
      drag,
    });
  }
}

function spawnOrbSparks(origin) {
  for (let i = 0; i < 2; i++) {
    const angle = Math.random() * TAU;
    const speed = 2 + Math.random() * 5;
    particles.spawn({
      position: {
        x: origin.x + (Math.random() - 0.5) * 1.8,
        y: origin.y + (Math.random() - 0.5) * 1.8,
        z: origin.z + (Math.random() - 0.5) * 1.8,
      },
      velocity: {
        x: Math.cos(angle) * speed,
        y: 2 + Math.random() * 5.5,
        z: Math.sin(angle) * speed,
      },
      color: Math.random() < 0.5 ? [0.8, 0.52, 1.0] : [1.0, 0.72, 0.36],
      size: 0.5 + Math.random() * 0.6,
      life: 0.35 + Math.random() * 0.4,
      gravity: 1.0,
      drag: 0.5,
    });
  }
}

/* ------------------------------------------------------------------ Cameras */

function syncCameraFov(fov) {
  camera.fov = fov;
  camera.updateProjectionMatrix();
  syncParticleScale();
}

function computeFlightCamera(outPos, outLook) {
  const cp = Math.cos(state.pitch * 0.62);
  const sp = Math.sin(state.pitch * 0.62);
  const fx = -Math.sin(state.yaw) * cp;
  const fy = sp;
  const fz = -Math.cos(state.yaw) * cp;
  const dist = 15.4 + clamp((state.speed - BASE_SPEED) * 0.05, -0.9, 1.6);

  outPos.set(state.pos.x - fx * dist, state.pos.y - fy * dist + 3.4, state.pos.z - fz * dist);

  getForward(state.yaw, state.pitch, gForward);
  outLook.set(
    state.pos.x + gForward.x * 6.5,
    state.pos.y + gForward.y * 6.5 + 1.0,
    state.pos.z + gForward.z * 6.5,
  );
}

function updateFlightCamera(dt, snap = false) {
  computeFlightCamera(camIdealPos, camIdealLook);

  if (snap) {
    camera.position.copy(camIdealPos);
    state.camLook.copy(camIdealLook);
  } else {
    camera.position.lerp(camIdealPos, 1 - Math.exp(-4.6 * dt));
    state.camLook.lerp(camIdealLook, 1 - Math.exp(-8 * dt));
  }

  // Keep the camera out of the terrain and the sea.
  const ground = Math.max(terrainHeight(camera.position.x, camera.position.z), 0);
  if (camera.position.y < ground + 2.2) camera.position.y = ground + 2.2;

  camera.lookAt(state.camLook);
  camera.rotateZ(state.roll * 0.12);

  if (state.shake > 0.002) {
    const s = state.shake;
    camera.position.x += (Math.random() - 0.5) * s * 0.55;
    camera.position.y += (Math.random() - 0.5) * s * 0.45;
  }

  const targetFov =
    58 +
    (state.boosting ? 6.5 : 0) +
    (state.firing ? 1.2 : 0) +
    clamp((state.speed - BASE_SPEED) * 0.07, -1.5, 3);

  if (snap) {
    syncCameraFov(targetFov);
  } else {
    syncCameraFov(damp(camera.fov, targetFov, 3, dt));
  }
}

function updateMenuCamera(dt, time, snap = false) {
  // Sit behind and to the right of the dragon, looking ahead toward the sunset.
  const fx = -Math.sin(state.yaw);
  const fz = -Math.cos(state.yaw);
  const rx = Math.cos(state.yaw);
  const rz = -Math.sin(state.yaw);
  const rise = Math.sin(time * 0.33) * 0.55;

  // Pull back on narrower aspect ratios so the whole dragon stays in frame,
  // then aim left of it so it sits on the right side of the wide title shot.
  const aspect = camera.aspect > 0 ? camera.aspect : 1.6;
  const fit = clamp(1 + 1.45 * (1.6 / aspect - 1), 1, 1.85);
  const drift = 1 + Math.sin(time * 0.17) * 0.04;
  const sway = Math.sin(time * 0.21) * 0.55;

  const camX = state.pos.x + (-fx * 18.0 + rx * 6.0) * fit + rx * sway;
  const camY = state.pos.y + 5.2 * fit + rise;
  const camZ = state.pos.z + (-fz * 18.0 + rz * 6.0) * fit + rz * sway;

  tmpLook.set(
    state.pos.x + (fx * 3.0 - rx * 6.4 * drift) * fit,
    state.pos.y + 1.3 * fit,
    state.pos.z + (fz * 3.0 - rz * 6.4 * drift) * fit,
  );
  tmpPos.set(camX, camY, camZ);

  if (snap) {
    camera.position.copy(tmpPos);
    state.camLook.copy(tmpLook);
  } else {
    camera.position.lerp(tmpPos, 1 - Math.exp(-1.8 * dt));
    state.camLook.lerp(tmpLook, 1 - Math.exp(-3.0 * dt));
  }

  camera.lookAt(state.camLook);

  if (snap) {
    syncCameraFov(44);
  } else {
    syncCameraFov(damp(camera.fov, 44, 2.5, dt));
  }
}

function updateOrbitCamera(dt) {
  state.orbitAngle += dt * 0.22;
  const r = 19;
  const px = state.pos.x + Math.sin(state.orbitAngle) * r;
  const pz = state.pos.z + Math.cos(state.orbitAngle) * r;
  const gy = Math.max(terrainHeight(px, pz), 0) + 4;

  tmpPos.set(px, Math.max(state.pos.y + 3.4, gy), pz);
  tmpLook.set(state.pos.x, state.pos.y + 0.8, state.pos.z);

  camera.position.lerp(tmpPos, 1 - Math.exp(-1.8 * dt));
  state.camLook.lerp(tmpLook, 1 - Math.exp(-4.0 * dt));
  camera.lookAt(state.camLook);
  syncCameraFov(damp(camera.fov, 52, 2.0, dt));
}

/* ------------------------------------------------------------------ HUD */

function updateHud(force = false) {
  setText(ui.crystalCount, `${state.crystals} / ${world.crystalTotal}`);
  setText(ui.beaconCount, `${state.beacons} / ${world.beaconTotal}`);

  const crystalPct = (state.crystals / world.crystalTotal) * 100;
  const beaconPct = (state.beacons / world.beaconTotal) * 100;
  ui.crystalBar.style.width = `${crystalPct}%`;
  ui.beaconBar.style.width = `${beaconPct}%`;

  setText(ui.speedValue, String(Math.round(state.speed * 3.6)));
  setText(ui.altitudeValue, String(Math.max(0, Math.round(state.pos.y))));
  setText(ui.timeValue, formatTime(state.playTime));

  const pct = Math.round(state.energy);
  setText(ui.energyPct, `${pct}%`);
  ui.energyFill.style.width = `${clamp(pct, 0, 100)}%`;
  ui.breathPanel.classList.toggle('low', state.energyLocked || pct < 25);

  // The minimap does not need 60 redraws per second.
  if (force || elapsed - lastMinimapDraw >= 1 / 15) {
    lastMinimapDraw = elapsed;
    drawMinimap(elapsed);
  }
}

function updateAttract(dt, time, snap = false) {
  const a = time * 0.14 + 2.01;
  state.pos.set(Math.sin(a) * 36, START_Y + Math.sin(time * 0.42) * 2.2, 300 + Math.cos(a) * 36);
  state.yaw = a - Math.PI / 2;
  state.pitch = 0.03 + Math.sin(time * 0.31) * 0.035;
  state.roll = 0.15 + Math.sin(time * 0.27) * 0.035;
  state.speed = BASE_SPEED;
  state.firing = false;
  state.boosting = false;
  state.inputClimb = 0;
  state.inputTurn = 0;

  dragon.group.position.copy(state.pos);
  dragon.group.rotation.set(state.pitch, state.yaw, state.roll, 'YXZ');
  updateDragon(dragon, {
    dt,
    time,
    climb: 0,
    turn: 0,
    speedRatio: 0.32,
    boosting: false,
    firing: false,
  });
  dragon.group.updateMatrixWorld(true);

  updateMenuCamera(dt, time, snap);
  updateWorld(world, dt, time, particles, camera);
  world.updateSun(state.pos);
  particles.update(dt);
  ui.fxFire.style.opacity = '0';
}

function updateCompleteScene(dt, time) {
  state.inputClimb = 0;
  state.inputTurn = 0;
  updateDragon(dragon, {
    dt,
    time,
    climb: 0,
    turn: 0,
    speedRatio: 0.3,
    boosting: false,
    firing: false,
  });
  dragon.group.updateMatrixWorld(true);
  state.shake = damp(state.shake, 0, 5, dt);
  updateOrbitCamera(dt);
  updateWorld(world, dt, time, particles, camera);
  world.updateSun(state.pos);
  particles.update(dt);
  ui.fxFire.style.opacity = '0';
}

/* --------------------------------------------------------------- Flow logic */

function resetFlight() {
  state.pos.set(START.x, START_Y, START.z);
  state.yaw = 0;
  state.pitch = 0.02;
  state.roll = 0;
  state.speed = BASE_SPEED;
  state.energy = MAX_ENERGY;
  state.energyLocked = false;
  state.firing = false;
  state.boosting = false;
  state.crystals = 0;
  state.beacons = 0;
  state.playTime = 0;
  state.topSpeed = 0;
  state.fireAcc = 0;
  state.regenDelay = 0;
  state.energyWarned = false;
  state.boundaryWarned = false;
  state.finishing = false;
  state.completeTimer = 0;
  state.completed = false;
  state.inputClimb = 0;
  state.inputTurn = 0;
  state.shake = 0;
  state.fx = 0;

  keys.clear();
  world.reset();
  particles.clear();
  ui.fxFire.style.opacity = '0';

  dragon.group.position.copy(state.pos);
  dragon.group.rotation.set(state.pitch, state.yaw, state.roll, 'YXZ');
  updateDragon(dragon, {
    dt: 0.016,
    time: elapsed,
    climb: 0,
    turn: 0,
    speedRatio: 0.45,
    boosting: false,
    firing: false,
  });
  dragon.group.updateMatrixWorld(true);

  updateHud(true);
}

function startFlight(fresh = true) {
  audio.init();
  if (fresh) resetFlight();
  keys.clear();
  releaseTouchButtons();
  blurActive();

  state.mode = 'playing';
  showOnlyScreen(null);
  ui.hud.classList.remove('hidden');
  ui.fxFire.style.opacity = '0';
  state.fx = 0;

  updateFlightCamera(0.016, true);
  audio.click();
  audio.setFlight(0.35, false);

  showToast(
    fresh
      ? 'Claim the ember crystals. Burn the shadow beacons.'
      : 'The sky is yours. Fly as long as you like.',
    'amber',
  );
}

function pauseFlight() {
  if (state.mode !== 'playing') return;
  state.mode = 'paused';
  keys.clear();
  releaseTouchButtons();
  state.firing = false;
  state.boosting = false;
  state.fx = 0;
  ui.fxFire.style.opacity = '0';
  showOnlyScreen('pause');
  audio.setFlight(0, false);
  blurActive();
  ui.resumeButton.focus({ preventScroll: true });
}

function resumeFlight() {
  if (state.mode !== 'paused') return;
  state.mode = 'playing';
  keys.clear();
  releaseTouchButtons();
  showOnlyScreen(null);
  blurActive();
  audio.setFlight(0.35, false);
}

function completeFlight() {
  state.mode = 'complete';
  state.completed = true;
  state.finishing = false;
  state.firing = false;
  state.boosting = false;
  keys.clear();
  releaseTouchButtons();

  state.orbitAngle = Math.atan2(camera.position.x - state.pos.x, camera.position.z - state.pos.z);

  setText(ui.statTime, formatTime(state.playTime));
  setText(ui.statCrystals, `${state.crystals} / ${world.crystalTotal}`);
  setText(ui.statBeacons, `${state.beacons} / ${world.beaconTotal}`);
  ui.statSpeed.innerHTML = `${Math.round(state.topSpeed * 3.6)} <small>km/h</small>`;

  showOnlyScreen('complete');
  audio.complete();
  audio.setFlight(0.18, false);
  ui.fxFire.style.opacity = '0';
  state.fx = 0;

  // A bright ring of embers around the victorious dragon.
  spawnBurst(state.pos, AMBER_PALETTE, 90, {
    speedMin: 5,
    speedMax: 18,
    sizeMin: 0.5,
    sizeMax: 1.3,
    lifeMin: 0.9,
    lifeMax: 1.9,
    gravity: 0.6,
    drag: 0.9,
    upBias: 1.5,
  });

  blurActive();
  ui.keepFlyingButton.focus({ preventScroll: true });
}

function keepFlying() {
  if (state.mode !== 'complete') return;
  state.mode = 'playing';
  keys.clear();
  releaseTouchButtons();
  showOnlyScreen(null);
  blurActive();
  audio.setFlight(0.35, false);
  showToast('The sky is yours. Fly as long as you like.', 'amber');
}

/* -------------------------------------------------------------- Flight logic */

function updateFlightPhysics(dt) {
  const climb =
    (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) -
    (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
  const turn =
    (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) -
    (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
  const boosting = keys.has('ShiftLeft') || keys.has('ShiftRight');

  state.inputClimb = climb;
  state.inputTurn = turn;
  state.boosting = boosting;

  // Pitch: climb or dive, with a gentle return to level flight.
  if (climb !== 0) {
    state.pitch = clamp(state.pitch + climb * 1.05 * dt, -PITCH_LIMIT, PITCH_LIMIT);
  } else {
    state.pitch = clamp(state.pitch - state.pitch * 0.85 * dt, -PITCH_LIMIT, PITCH_LIMIT);
  }

  // Yaw and bank.
  const turnRate = (1.3 + (boosting ? 0.1 : 0)) * (1 - 0.16 * clamp(Math.abs(state.pitch), 0, 1));
  state.yaw += turn * turnRate * dt;

  // Soft boundary: turn the dragon back toward the isle.
  const dist = Math.hypot(state.pos.x, state.pos.z);
  let boundarySteer = 0;
  if (dist > BOUNDARY) {
    const strength = smoothstep(BOUNDARY, HARD_BOUNDARY, dist);
    const targetYaw = Math.atan2(state.pos.x, state.pos.z);
    state.yaw = angleLerp(state.yaw, targetYaw, clamp(strength * 2.5 * dt, 0, 1));
    boundarySteer = clamp(angleDelta(state.yaw, targetYaw), -1, 1);
    if (!state.boundaryWarned) {
      state.boundaryWarned = true;
      showToast('The mists push you back toward the isle.', 'mist');
    }
  } else if (dist < BOUNDARY - 26) {
    state.boundaryWarned = false;
  }

  const rollTarget = clamp(turn * 0.62 + boundarySteer * 0.42 - (boosting ? 0.035 : 0), -0.72, 0.72);
  state.roll = damp(state.roll, rollTarget, 5.2, dt);

  // Speed: surge is always available and interacts with pitch.
  const outOfBounds = dist > BOUNDARY + 8 ? -6 : 0;
  const speedTarget = clamp(
    (boosting ? SURGE_SPEED : BASE_SPEED) - Math.sin(state.pitch) * 20 + outOfBounds,
    MIN_SPEED_CAP,
    MAX_SPEED_CAP,
  );
  state.speed = damp(state.speed, speedTarget, boosting ? 2.0 : 1.25, dt);

  // Move.
  getForward(state.yaw, state.pitch, gForward);
  state.pos.addScaledVector(gForward, state.speed * dt);

  // Terrain and sea floor.
  const ground = Math.max(terrainHeight(state.pos.x, state.pos.z), 0);
  const minY = ground + (ground > 0.05 ? 4.2 : 5.2);
  if (state.pos.y < minY) {
    state.pos.y = minY;
    state.pitch = Math.max(state.pitch, 0.14);
    state.speed *= Math.max(0, 1 - 1.8 * dt);
    state.shake = Math.max(state.shake, 0.35);
  }

  // Soft ceiling.
  if (state.pos.y > 158) {
    state.pos.y = damp(state.pos.y, 158, 3, dt);
    state.pitch = Math.min(state.pitch, -0.04);
  }

  // Hard limit at the edge of the mists.
  const distAfter = Math.hypot(state.pos.x, state.pos.z);
  if (distAfter > HARD_BOUNDARY) {
    const k = HARD_BOUNDARY / distAfter;
    state.pos.x *= k;
    state.pos.z *= k;
  }

  // Dragonfire and energy.
  let wantsFire = keys.has('Space') && !state.energyLocked && state.energy > 0;
  if (wantsFire) {
    state.energy -= FIRE_DRAIN * dt;
    state.regenDelay = 0.65;
    if (state.energy <= 0) {
      state.energy = 0;
      state.energyLocked = true;
      wantsFire = false;
      if (!state.energyWarned) {
        state.energyWarned = true;
        showToast('Your fire is spent. Let it build again.', 'violet');
      }
    }
  } else {
    state.regenDelay -= dt;
    if (state.regenDelay <= 0) {
      state.energy = Math.min(MAX_ENERGY, state.energy + FIRE_REGEN * dt);
    }
    if (state.energyLocked && state.energy >= 22) {
      state.energyLocked = false;
      state.energyWarned = false;
    }
  }
  state.energy = clamp(state.energy, 0, MAX_ENERGY);
  state.firing = wantsFire;
}

function applyDragonTransform(dt, time) {
  dragon.group.position.copy(state.pos);
  dragon.group.rotation.set(state.pitch, state.yaw, state.roll, 'YXZ');
  updateDragon(dragon, {
    dt,
    time,
    climb: state.inputClimb,
    turn: state.inputTurn,
    speedRatio: clamp((state.speed - 24) / (SURGE_SPEED - 24), 0, 1.15),
    boosting: state.boosting,
    firing: state.firing,
  });
  dragon.group.updateMatrixWorld(true);
}

function emitDragonfire(dt) {
  if (!state.firing) {
    state.fireAcc = 0;
    return;
  }

  state.fireAcc += dt * 165;
  let count = Math.floor(state.fireAcc);
  state.fireAcc -= count;

  for (let i = 0; i < count; i++) {
    const core = Math.random() < 0.38;
    gOrigin.copy(gMouth).addScaledVector(gForward, 0.5);
    gOrigin.x += (Math.random() - 0.5) * 0.3;
    gOrigin.y += (Math.random() - 0.5) * 0.26;
    gOrigin.z += (Math.random() - 0.5) * 0.3;

    // A narrow stream that widens slightly toward the far end.
    const spread = core ? 0.15 : 0.24;
    gDir
      .set(
        gForward.x + (Math.random() - 0.5) * spread * 2,
        gForward.y + (Math.random() - 0.5) * spread * 1.8 + (core ? 0.01 : 0.035),
        gForward.z + (Math.random() - 0.5) * spread * 2,
      )
      .normalize();

    const speed = (core ? 48 : 38) + Math.random() * (core ? 22 : 24) + state.speed * 0.45;
    gVel.copy(gDir).multiplyScalar(speed);

    if (core) {
      particles.spawn({
        position: gOrigin,
        velocity: gVel,
        color: [1.0, 0.64, 0.22],
        size: 0.82 + Math.random() * 0.62,
        life: 0.28 + Math.random() * 0.16,
        gravity: 1.5,
        drag: 0.9,
      });
    } else {
      const warm = Math.random() < 0.5;
      particles.spawn({
        position: gOrigin,
        velocity: gVel,
        color: warm ? [1.0, 0.31, 0.05] : [1.0, 0.17, 0.028],
        size: 1.25 + Math.random() * 1.05,
        life: 0.46 + Math.random() * 0.3,
        gravity: 1.9,
        drag: 0.9,
      });
    }

    // Occasional spark that flies farther and lives longer.
    if (Math.random() < 0.06) {
      tmpVel.x = gVel.x * 0.7 + (Math.random() - 0.5) * 11;
      tmpVel.y = gVel.y * 0.7 + Math.random() * 8;
      tmpVel.z = gVel.z * 0.7 + (Math.random() - 0.5) * 11;
      particles.spawn({
        position: gOrigin,
        velocity: tmpVel,
        color: [1.0, 0.62, 0.2],
        size: 0.45 + Math.random() * 0.35,
        life: 0.7 + Math.random() * 0.65,
        gravity: -1.2,
        drag: 0.45,
      });
    }
  }
}

function collectCrystal(crystal) {
  crystal.group.getWorldPosition(gTarget);
  world.collectCrystal(crystal);

  state.crystals += 1;
  state.energy = Math.min(MAX_ENERGY, state.energy + 35);
  if (state.energyLocked && state.energy >= 22) {
    state.energyLocked = false;
    state.energyWarned = false;
  }
  state.regenDelay = 0;
  state.shake = Math.max(state.shake, 0.12);

  audio.crystal();
  spawnBurst(gTarget, AMBER_PALETTE, 46, {
    speedMin: 3.5,
    speedMax: 11,
    sizeMin: 0.4,
    sizeMax: 1.05,
    lifeMin: 0.5,
    lifeMax: 1.15,
    gravity: 1.5,
    drag: 1.0,
    upBias: 0.9,
  });

  showToast(`Ember crystal claimed — ${state.crystals} / ${world.crystalTotal}`, 'amber');
}

function checkCrystalPickups() {
  const radiusSq = CRYSTAL_PICKUP * CRYSTAL_PICKUP;
  for (const crystal of world.crystals) {
    if (crystal.collected) continue;
    const dx = crystal.x - state.pos.x;
    const dy = crystal.group.position.y - state.pos.y;
    const dz = crystal.z - state.pos.z;
    if (dx * dx + dy * dy + dz * dz <= radiusSq) collectCrystal(crystal);
  }
}

function burnBeacon(beacon, orbPos) {
  world.burnBeacon(beacon);
  state.beacons += 1;
  state.shake = Math.max(state.shake, 0.55);

  audio.burn();
  spawnBurst(orbPos, VIOLET_PALETTE, 74, {
    speedMin: 6,
    speedMax: 22,
    sizeMin: 0.5,
    sizeMax: 1.35,
    lifeMin: 0.7,
    lifeMax: 1.6,
    gravity: -2.2,
    drag: 0.75,
    upBias: 2.0,
  });

  showToast(`Shadow beacon burned — ${state.beacons} / ${world.beaconTotal}`, 'violet');
}

function checkBeaconHits(dt) {
  for (const beacon of world.beacons) {
    if (beacon.burned) continue;
    beacon.orbGroup.getWorldPosition(gTarget);
    gDir.subVectors(gTarget, gMouth);
    const dist = gDir.length();

    let hitting = false;
    if (state.firing && dist > 0.01 && dist < BEACON_RANGE) {
      gDir.multiplyScalar(1 / dist);
      hitting = gDir.dot(gForward) > BEACON_CONE;
    }

    if (hitting) {
      beacon.heat = Math.min(1.25, beacon.heat + dt);
      beacon.heatSpark -= dt;
      if (beacon.heatSpark <= 0) {
        beacon.heatSpark = 0.045;
        spawnOrbSparks(gTarget);
      }
      if (beacon.heat >= BEACON_BURN_TIME) {
        burnBeacon(beacon, gTarget);
      }
    } else {
      beacon.heat = Math.max(0, beacon.heat - dt * 0.7);
    }
  }
}

function burnVillageHouse(house, pos) {
  world.burnHouse(house);
  state.shake = Math.max(state.shake, 0.5);
  audio.burn();

  spawnBurst(pos, AMBER_PALETTE, 80, {
    speedMin: 4,
    speedMax: 18,
    sizeMin: 0.5,
    sizeMax: 1.5,
    lifeMin: 0.7,
    lifeMax: 1.8,
    gravity: -1.6,
    drag: 0.6,
    upBias: 2.2,
  });

  showToast('A village house is burning!', 'amber');
}

function strikeAnimal(animal, pos) {
  world.killAnimal(animal);
  state.shake = Math.max(state.shake, 0.16);

  spawnBurst(pos, [[0.95, 0.92, 0.82], [1.0, 0.58, 0.24], [0.82, 0.78, 0.68]], 26, {
    speedMin: 2.5,
    speedMax: 8,
    sizeMin: 0.3,
    sizeMax: 0.8,
    lifeMin: 0.4,
    lifeMax: 0.95,
    gravity: 1.0,
    drag: 0.9,
    upBias: 1.3,
  });

  showToast('A sheep is struck down.', 'amber');
}

function checkVillageHits(dt) {
  for (const house of world.village.houses) {
    if (house.burned) continue;
    gTarget.set(house.x, house.floorY + 1.9, house.z);
    gDir.subVectors(gTarget, gMouth);
    const dist = gDir.length();

    let hitting = false;
    if (state.firing && dist > 0.01 && dist < HOUSE_RANGE) {
      gDir.multiplyScalar(1 / dist);
      hitting = gDir.dot(gForward) > HOUSE_CONE;
    }

    if (hitting) {
      house.heat = Math.min(1.25, house.heat + dt);
      house.heatSpark -= dt;
      if (house.heatSpark <= 0) {
        house.heatSpark = 0.09;
        spawnOrbSparks(gTarget);
      }
      if (house.heat >= HOUSE_BURN_TIME) {
        burnVillageHouse(house, gTarget);
      }
    } else {
      house.heat = Math.max(0, house.heat - dt * 0.7);
    }
  }

  for (const animal of world.village.animals) {
    if (animal.dead) continue;
    const px = animal.group.position.x;
    const py = animal.group.position.y;
    const pz = animal.group.position.z;
    gTarget.set(px, py + 0.85, pz);
    gDir.subVectors(gTarget, gMouth);
    const dist = gDir.length();

    let hitting = false;
    if (state.firing && dist > 0.01 && dist < ANIMAL_RANGE) {
      gDir.multiplyScalar(1 / dist);
      hitting = gDir.dot(gForward) > ANIMAL_CONE;
    }

    if (hitting) {
      animal.heat = Math.min(1.2, animal.heat + dt);
      if (animal.heat >= ANIMAL_KILL_TIME) {
        strikeAnimal(animal, gTarget);
      }
    } else {
      animal.heat = Math.max(0, animal.heat - dt * 0.8);
    }
  }
}

function updatePlaying(dt, time) {
  updateFlightPhysics(dt);

  state.playTime += dt;
  state.topSpeed = Math.max(state.topSpeed, state.speed);

  applyDragonTransform(dt, time);
  dragon.mouth.getWorldPosition(gMouth);

  emitDragonfire(dt);
  checkCrystalPickups();
  checkBeaconHits(dt);
  checkVillageHits(dt);

  // Keep the wind and fire layers in step with the flight.
  audio.setFlight(clamp((state.speed - 24) / (SURGE_SPEED - 24), 0, 1.15), state.firing);

  // Completion: a short beat after the final objective, then the overlay.
  if (state.mode === 'playing') {
    if (!state.completed && state.crystals >= world.crystalTotal && state.beacons >= world.beaconTotal) {
      if (!state.finishing) {
        state.finishing = true;
        state.completeTimer = 1.15;
        showToast('The last shadow falls. The isle is free!', 'amber');
      }
      state.completeTimer -= dt;
      if (state.completeTimer <= 0) completeFlight();
    }
  }

  state.shake = damp(state.shake, 0, 5, dt);

  if (state.mode === 'playing') {
    updateFlightCamera(dt);
    state.fx = damp(state.fx, state.firing ? 0.95 : state.boosting ? 0.2 : 0, 8, dt);
    ui.fxFire.style.opacity = state.fx.toFixed(3);
    updateWorld(world, dt, time, particles, camera);
    world.updateSun(state.pos);
    particles.update(dt);
    updateHud();
  } else {
    // Just switched to the completion overlay this frame; keep the frame coherent.
    updateCompleteScene(0.016, time);
  }
}

/* --------------------------------------------------------------- User input */

const CONTROL_CODES = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Space',
  'ShiftLeft',
  'ShiftRight',
]);

function isButtonFocused() {
  return document.activeElement instanceof HTMLElement && document.activeElement.tagName === 'BUTTON';
}

window.addEventListener('keydown', (event) => {
  const code = event.code;
  const buttonFocused = isButtonFocused();
  // Let Space press a focused button on the menu and overlay screens. While
  // flying, Space is always dragonfire and must not click a focused HUD button.
  const nativeSpace = buttonFocused && state.mode !== 'playing';

  if (code.startsWith('Arrow') || (code === 'Space' && !nativeSpace)) event.preventDefault();

  if (event.repeat) {
    if (state.mode === 'playing' && CONTROL_CODES.has(code)) keys.add(code);
    return;
  }

  if (state.mode === 'menu') {
    if ((code === 'Enter' || code === 'Space') && !buttonFocused) startFlight(true);
    return;
  }

  if (code === 'Escape' || code === 'KeyP') {
    if (state.mode === 'playing') pauseFlight();
    else if (state.mode === 'paused') resumeFlight();
    return;
  }

  if (code === 'KeyM') {
    toggleMute();
    return;
  }

  if (state.mode === 'paused') {
    if (code === 'Enter' && !buttonFocused) resumeFlight();
    return;
  }

  if (state.mode === 'complete') {
    if (code === 'Enter' && !buttonFocused) keepFlying();
    return;
  }

  if (state.mode === 'playing' && CONTROL_CODES.has(code)) keys.add(code);
});

window.addEventListener('keyup', (event) => {
  keys.delete(event.code);
});

window.addEventListener('blur', () => {
  keys.clear();
  releaseTouchButtons();
});

/* Touch controls: on-screen buttons press the same key codes as the keyboard. */
function releaseTouchButtons() {
  if (!ui.touchControls) return;
  ui.touchControls.querySelectorAll('.touch-btn.active').forEach((button) => {
    keys.delete(button.dataset.code);
    button.classList.remove('active');
  });
}

if (ui.touchControls) {
  const press = (event) => {
    const button = event.target.closest('[data-code]');
    if (!button) return;
    event.preventDefault();
    if (state.mode !== 'playing') return;
    keys.add(button.dataset.code);
    button.classList.add('active');
    try {
      button.setPointerCapture(event.pointerId);
    } catch {
      /* Pointer capture is optional. */
    }
  };
  const release = (event) => {
    const button = event.target.closest('[data-code]');
    if (!button) return;
    keys.delete(button.dataset.code);
    button.classList.remove('active');
  };
  ui.touchControls.addEventListener('pointerdown', press);
  ui.touchControls.addEventListener('pointerup', release);
  ui.touchControls.addEventListener('pointercancel', release);
  ui.touchControls.addEventListener('lostpointercapture', release);
  ui.touchControls.addEventListener('contextmenu', (event) => event.preventDefault());
}

/* Install prompt: shown when the browser offers to install the app. */
let installPrompt = null;

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  ui.installButton?.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  ui.installButton?.classList.add('hidden');
});

ui.installButton?.addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  ui.installButton.classList.add('hidden');
});

window.addEventListener('resize', () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  applyQuality(qualityIndex);
  syncParticleScale();
});

ui.startButton.addEventListener('click', () => startFlight(true));
ui.pauseButton.addEventListener('click', () => pauseFlight());
ui.muteButton.addEventListener('click', () => toggleMute());
ui.resumeButton.addEventListener('click', () => resumeFlight());
ui.restartButton.addEventListener('click', () => startFlight(true));
ui.keepFlyingButton.addEventListener('click', () => keepFlying());
ui.flyAgainButton.addEventListener('click', () => startFlight(true));

/* -------------------------------------------------------------------- Loop */

let lastFrameTime = performance.now();

function animate() {
  window.requestAnimationFrame(animate);

  const now = performance.now();
  watchFrameTime(now);
  const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
  lastFrameTime = now;
  elapsed += dt;

  if (state.mode === 'menu') {
    updateAttract(dt, elapsed, false);
  } else if (state.mode === 'playing') {
    updatePlaying(dt, elapsed);
  } else if (state.mode === 'complete') {
    updateCompleteScene(dt, elapsed);
  }
  // Paused: freeze the simulation and keep showing the last frame.

  composer.render();

  if (!hasRendered) {
    hasRendered = true;
    bootFirstFrameMs = performance.now() - bootStart;
    ui.loading.classList.add('done');
    window.setTimeout(() => {
      if (ui.loading.parentNode) ui.loading.parentNode.removeChild(ui.loading);
    }, 800);
  }
}

/* ------------------------------------------------------------- Debug hooks */

window.__EMBERWING__ = {
  state,
  world,
  camera,
  renderer,
  scene,
  dragon,
  particles,
  composer,
  aoPass,
  godRaysPass,
  get quality() {
    return QUALITY_TIERS[qualityIndex].name;
  },
  get pixelRatio() {
    return currentPixelRatio();
  },
  get bootTiming() {
    return {
      envMs: Math.round(bootEnvMs),
      worldMs: Math.round(bootWorldMs - bootEnvMs),
      firstFrameMs: Math.round(bootFirstFrameMs),
    };
  },
  setQuality(index, lock = false) {
    qualityLocked = lock;
    applyQuality(index);
    perfStart = performance.now() + 1200;
  },
  snapshot() {
    return {
      mode: state.mode,
      pos: state.pos.toArray().map((n) => +n.toFixed(2)),
      yaw: +state.yaw.toFixed(3),
      pitch: +state.pitch.toFixed(3),
      roll: +state.roll.toFixed(3),
      speed: +state.speed.toFixed(2),
      energy: +state.energy.toFixed(1),
      firing: state.firing,
      crystals: state.crystals,
      beacons: state.beacons,
      playTime: +state.playTime.toFixed(2),
      topSpeed: +state.topSpeed.toFixed(2),
      completed: state.completed,
    };
  },
  /** Test helper: move the dragon while in flight. */
  teleport(x, y, z, yaw = state.yaw, pitch = state.pitch) {
    if (state.mode !== 'playing') return false;
    state.pos.set(x, y, z);
    state.yaw = yaw;
    state.pitch = pitch;
    state.roll = 0;
    state.speed = BASE_SPEED;
    state.camLook.set(x, y, z);
    dragon.group.position.copy(state.pos);
    dragon.group.rotation.set(state.pitch, state.yaw, state.roll, 'YXZ');
    dragon.group.updateMatrixWorld(true);
    updateFlightCamera(0.016, true);
    return true;
  },
  /** Test helper: point the dragon at a world position. */
  aimAt(x, y, z) {
    if (state.mode !== 'playing') return false;
    const dx = x - state.pos.x;
    const dy = y - state.pos.y;
    const dz = z - state.pos.z;
    state.yaw = Math.atan2(-dx, -dz);
    state.pitch = clamp(Math.atan2(dy, Math.hypot(dx, dz)), -PITCH_LIMIT, PITCH_LIMIT);
    state.roll = 0;
    updateFlightCamera(0.016, true);
    return true;
  },
};

/* -------------------------------------------------------------------- Start */

registerSW({ immediate: true });

syncMuteButton();
resetFlight();
state.mode = 'menu';
updateAttract(1 / 60, 0, true);
animate();
