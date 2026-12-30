import * as THREE from 'three';

const VERTEX_SHADER = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aAlpha;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = min(320.0, aSize * uScale / max(1.0, -mvPosition.z));
    vColor = aColor;
    vAlpha = aAlpha;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float core = smoothstep(0.5, 0.0, d);
    float alpha = pow(core, 1.35) * vAlpha;
    vec3 color = vColor * (0.85 + 0.9 * core);
    gl_FragColor = vec4(color, alpha);
  }
`;

/**
 * A small pooled particle system rendered as soft additive points.
 * Used for dragonfire, collect bursts, beacon embers and volcano sparks.
 */
export class ParticleSystem {
  constructor(scene, max = 1600) {
    this.max = max;
    this.cursor = 0;

    this.positions = new Float32Array(max * 3);
    this.colors = new Float32Array(max * 3);
    this.sizes = new Float32Array(max);
    this.startSizes = new Float32Array(max);
    this.alphas = new Float32Array(max);
    this.lives = new Float32Array(max);
    this.maxLives = new Float32Array(max);
    this.velocities = new Float32Array(max * 3);
    this.gravity = new Float32Array(max);
    this.drag = new Float32Array(max);

    // Park unused particles far below the world.
    for (let i = 0; i < max; i++) {
      this.positions[i * 3 + 1] = -9999;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1));

    this.material = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 600 } },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.geometry = geometry;
    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 6;
    scene.add(this.points);
  }

  setViewport(height, fovDegrees) {
    const fov = (fovDegrees * Math.PI) / 180;
    this.material.uniforms.uScale.value = height / (2 * Math.tan(fov / 2));
  }

  spawn({
    position,
    velocity = { x: 0, y: 0, z: 0 },
    color = [1, 0.6, 0.2],
    size = 1,
    life = 0.7,
    gravity = 0,
    drag = 0,
  }) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.max;
    const i3 = i * 3;

    this.positions[i3] = position.x;
    this.positions[i3 + 1] = position.y;
    this.positions[i3 + 2] = position.z;

    this.velocities[i3] = velocity.x;
    this.velocities[i3 + 1] = velocity.y;
    this.velocities[i3 + 2] = velocity.z;

    this.colors[i3] = color[0];
    this.colors[i3 + 1] = color[1];
    this.colors[i3 + 2] = color[2];

    this.sizes[i] = size;
    this.startSizes[i] = size;
    this.alphas[i] = 1;
    this.lives[i] = life;
    this.maxLives[i] = life;
    this.gravity[i] = gravity;
    this.drag[i] = drag;
  }

  update(dt) {
    let touched = false;
    const {
      positions,
      velocities,
      lives,
      maxLives,
      alphas,
      sizes,
      startSizes,
      gravity,
      drag,
    } = this;

    for (let i = 0; i < this.max; i++) {
      if (lives[i] <= 0) continue;
      touched = true;

      lives[i] -= dt;
      if (lives[i] <= 0) {
        lives[i] = 0;
        alphas[i] = 0;
        sizes[i] = 0;
        positions[i * 3 + 1] = -9999;
        continue;
      }

      const i3 = i * 3;
      const damping = Math.exp(-drag[i] * dt);
      velocities[i3] *= damping;
      velocities[i3 + 1] = velocities[i3 + 1] * damping + gravity[i] * dt;
      velocities[i3 + 2] *= damping;

      positions[i3] += velocities[i3] * dt;
      positions[i3 + 1] += velocities[i3 + 1] * dt;
      positions[i3 + 2] += velocities[i3 + 2] * dt;

      const ratio = lives[i] / maxLives[i];
      alphas[i] = Math.pow(ratio, 0.7);
      sizes[i] = startSizes[i] * (0.45 + 0.55 * ratio);
    }

    if (touched) {
      this.geometry.attributes.position.needsUpdate = true;
      this.geometry.attributes.aColor.needsUpdate = true;
      this.geometry.attributes.aSize.needsUpdate = true;
      this.geometry.attributes.aAlpha.needsUpdate = true;
    }
  }

  clear() {
    for (let i = 0; i < this.max; i++) {
      this.lives[i] = 0;
      this.alphas[i] = 0;
      this.sizes[i] = 0;
      this.positions[i * 3 + 1] = -9999;
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aSize.needsUpdate = true;
    this.geometry.attributes.aAlpha.needsUpdate = true;
  }
}
