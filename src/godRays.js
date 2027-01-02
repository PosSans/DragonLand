import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// Screen-space god rays ("sun shafts"). The pass finds the sun on screen,
// takes only bright pixels of the unblocked sky near it, spreads them along
// lines that point at the sun, and adds the result to the scene colour.
// Geometry that covers the sun removes those sky pixels, so the shafts fade
// out behind hills, trees, clouds and the dragon.

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const MASK_FRAGMENT = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tDepth;
  uniform vec2 uSunUv;
  uniform float uAspect;
  uniform float uHalo;
  uniform float uThreshold;
  varying vec2 vUv;

  float interleavedGradientNoise(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  void main() {
    vec3 col = texture2D(tDiffuse, vUv).rgb;
    float depth = texture2D(tDepth, vUv).x;

    // Only the sky (depth 1) can send light. Solid meshes block it.
    float sky = step(0.99999, depth);

    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    float jitter = (interleavedGradientNoise(gl_FragCoord.xy) - 0.5) * 0.04;
    float bright = smoothstep(uThreshold, uThreshold + 0.9, lum + jitter);

    // Halo around the sun in screen space: far sky pixels give no shafts.
    vec2 d = (vUv - uSunUv) * vec2(uAspect, 1.0);
    float radial = exp(-dot(d, d) / (uHalo * uHalo));

    gl_FragColor = vec4(vec3(sky * bright * radial), 1.0);
  }
`;

const RAYS_FRAGMENT = /* glsl */ `
  uniform sampler2D tMask;
  uniform vec2 uSunUv;
  uniform float uDensity;
  varying vec2 vUv;

  float interleavedGradientNoise(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  void main() {
    vec2 dir = uSunUv - vUv;
    float jitter = interleavedGradientNoise(gl_FragCoord.xy);
    float sum = 0.0;
    float weightSum = 0.0;
    for (int i = 0; i < SAMPLES; i++) {
      float t = (float(i) + jitter) / float(SAMPLES);
      float weight = (1.0 - t) * (1.0 - t);
      weightSum += weight;
      vec2 uv = vUv + dir * t * uDensity;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;
      sum += texture2D(tMask, uv).r * weight;
    }
    gl_FragColor = vec4(vec3(sum / max(weightSum, 0.0001)), 1.0);
  }
`;

const COMPOSITE_FRAGMENT = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tRays;
  uniform vec3 uColor;
  uniform float uIntensity;
  varying vec2 vUv;

  void main() {
    vec4 col = texture2D(tDiffuse, vUv);
    float rays = texture2D(tRays, vUv).r;
    gl_FragColor = vec4(col.rgb + rays * uColor * uIntensity, col.a);
  }
`;

const _sun = new THREE.Vector3();

export class GodRaysPass extends Pass {
  constructor(camera, sunDir, depthTexture, width = 1, height = 1, options = {}) {
    super();
    this.camera = camera;
    this.sunDir = sunDir.clone().normalize();
    this.depthTexture = depthTexture;
    this.intensity = options.intensity ?? 0.6;
    this.density = options.density ?? 0.85;
    this.halo = options.halo ?? 0.24;
    this.threshold = options.threshold ?? 0.32;
    this.color = new THREE.Color(options.color ?? 0xffb066);
    this.visibility = 0;

    // The shafts are soft, so the mask and ray passes run at a third of the
    // screen size. The final composite still runs at full resolution.
    const hw = Math.max(1, Math.floor(width / 3));
    const hh = Math.max(1, Math.floor(height / 3));
    const targetOptions = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    };
    this.maskTarget = new THREE.WebGLRenderTarget(hw, hh, targetOptions);
    this.raysTarget = new THREE.WebGLRenderTarget(hw, hh, targetOptions);
    this.maskTarget.texture.name = 'GodRays.mask';
    this.raysTarget.texture.name = 'GodRays.rays';

    this.maskMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: depthTexture },
        uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
        uAspect: { value: width / Math.max(1, height) },
        uHalo: { value: this.halo },
        uThreshold: { value: this.threshold },
      },
      vertexShader: VERTEX,
      fragmentShader: MASK_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.raysMaterial = new THREE.ShaderMaterial({
      defines: { SAMPLES: 32 },
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
        uDensity: { value: this.density },
      },
      vertexShader: VERTEX,
      fragmentShader: RAYS_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tRays: { value: this.raysTarget.texture },
        uColor: { value: this.color },
        uIntensity: { value: 0 },
      },
      vertexShader: VERTEX,
      fragmentShader: COMPOSITE_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.quad = new FullScreenQuad(this.maskMaterial);
  }

  setSize(width, height) {
    const hw = Math.max(1, Math.floor(width / 3));
    const hh = Math.max(1, Math.floor(height / 3));
    this.maskTarget.setSize(hw, hh);
    this.raysTarget.setSize(hw, hh);
    this.maskMaterial.uniforms.uAspect.value = width / Math.max(1, height);
  }

  /** Find the sun on screen and how strongly the shafts should show. */
  _updateSun() {
    const camera = this.camera;
    camera.updateMatrixWorld();
    _sun.copy(camera.position).addScaledVector(this.sunDir, 1000).project(camera);

    // project() flips z when the point is behind the camera.
    let vis = _sun.z < 1 ? 1 : 0;
    // Fade the shafts out as the sun leaves the frame.
    const edge = Math.min(1 - Math.abs(_sun.x), 1 - Math.abs(_sun.y));
    const t = THREE.MathUtils.clamp((edge + 0.25) / 0.5, 0, 1);
    vis *= t * t * (3 - 2 * t);
    this.visibility = vis;

    const u = _sun.x * 0.5 + 0.5;
    const v = _sun.y * 0.5 + 0.5;
    this.maskMaterial.uniforms.uSunUv.value.set(u, v);
    this.raysMaterial.uniforms.uSunUv.value.set(u, v);
  }

  render(renderer, writeBuffer, readBuffer) {
    this._updateSun();
    const { quad } = this;

    // 1. Bright sky mask near the sun (half resolution).
    this.maskMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.maskMaterial.uniforms.tDepth.value = this.depthTexture;
    quad.material = this.maskMaterial;
    renderer.setRenderTarget(this.maskTarget);
    quad.render(renderer);

    // 2. Spread the mask toward the sun.
    quad.material = this.raysMaterial;
    renderer.setRenderTarget(this.raysTarget);
    quad.render(renderer);

    // 3. Add the shafts to the scene colour.
    this.compositeMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.compositeMaterial.uniforms.uIntensity.value = this.intensity * this.visibility;
    quad.material = this.compositeMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    quad.render(renderer);
  }

  dispose() {
    this.maskTarget.dispose();
    this.raysTarget.dispose();
    this.maskMaterial.dispose();
    this.raysMaterial.dispose();
    this.compositeMaterial.dispose();
    this.quad.dispose();
  }
}
