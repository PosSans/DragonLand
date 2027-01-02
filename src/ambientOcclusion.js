import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { mulberry32 } from './noise.js';

const SSAO_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SSAO_FRAGMENT = /* glsl */ `
  uniform sampler2D tDepth;
  uniform sampler2D tNormal;
  uniform mat4 uProjection;
  uniform mat4 uInverseProjection;
  uniform vec3 uKernel[SAMPLES];
  uniform float uCameraNear;
  uniform float uCameraFar;
  uniform float uRadius;
  uniform float uBias;
  uniform float uPower;
  varying vec2 vUv;

  #include <packing>

  float viewZ(float depth) {
    return perspectiveDepthToViewZ(depth, uCameraNear, uCameraFar);
  }

  vec3 viewPosition(vec2 uv, float depth) {
    vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    vec4 view = uInverseProjection * clip;
    return view.xyz / view.w;
  }

  // Per-pixel rotation so the sample pattern does not show banding.
  float interleavedGradientNoise(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  void main() {
    float depth = texture2D(tDepth, vUv).x;
    vec4 normalSample = texture2D(tNormal, vUv);
    if (depth >= 0.999999 || normalSample.a < 0.5) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }

    vec3 viewPos = viewPosition(vUv, depth);
    vec3 normal = normalize(normalSample.rgb * 2.0 - 1.0);

    float angle = interleavedGradientNoise(gl_FragCoord.xy) * 6.28318530718;
    vec3 randomVec = vec3(cos(angle), sin(angle), 0.0);
    vec3 tangent = normalize(randomVec - normal * dot(randomVec, normal));
    vec3 bitangent = cross(normal, tangent);
    mat3 tbn = mat3(tangent, bitangent, normal);

    float occlusion = 0.0;
    for (int i = 0; i < SAMPLES; i++) {
      vec3 samplePos = viewPos + tbn * (uKernel[i] * uRadius);
      vec4 offset = uProjection * vec4(samplePos, 1.0);
      offset.xyz /= offset.w;
      vec2 sampleUv = offset.xy * 0.5 + 0.5;
      if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) continue;

      float sampleDepth = texture2D(tDepth, sampleUv).x;
      float sampleZ = viewZ(sampleDepth);
      // In view space z is negative: geometry closer to the camera sits in
      // front of the sample point, so it blocks part of the hemisphere.
      float delta = sampleZ - samplePos.z;
      float rangeCheck = smoothstep(0.0, 1.0, uRadius / max(abs(viewPos.z - sampleZ), 0.0001));
      occlusion += step(uBias, delta) * rangeCheck;
    }

    float ao = 1.0 - occlusion / float(SAMPLES);
    ao = pow(clamp(ao, 0.0, 1.0), uPower);
    gl_FragColor = vec4(vec3(ao), 1.0);
  }
`;

const BLUR_FRAGMENT = /* glsl */ `
  uniform sampler2D tAO;
  uniform sampler2D tDepth;
  uniform vec2 uTexel;
  uniform float uCameraNear;
  uniform float uCameraFar;
  varying vec2 vUv;

  #include <packing>

  float viewZ(vec2 uv) {
    return perspectiveDepthToViewZ(texture2D(tDepth, uv).x, uCameraNear, uCameraFar);
  }

  void main() {
    float centerZ = viewZ(vUv);
    float sum = 0.0;
    float weightSum = 0.0;
    for (int x = -2; x <= 2; x++) {
      for (int y = -2; y <= 2; y++) {
        vec2 uv = vUv + vec2(float(x), float(y)) * uTexel * 1.5;
        float z = viewZ(uv);
        // Depth-aware weight: do not blur occlusion across silhouettes.
        float weight = exp(-abs(z - centerZ) * 0.6);
        sum += texture2D(tAO, uv).r * weight;
        weightSum += weight;
      }
    }
    gl_FragColor = vec4(vec3(sum / max(weightSum, 0.0001)), 1.0);
  }
`;

const COMPOSITE_FRAGMENT = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tAO;
  uniform float uIntensity;
  varying vec2 vUv;

  void main() {
    vec4 color = texture2D(tDiffuse, vUv);
    float ao = texture2D(tAO, vUv).r;
    gl_FragColor = vec4(color.rgb * mix(1.0, ao, uIntensity), color.a);
  }
`;

function makeKernel(samples, seed = 1337) {
  const rng = mulberry32(seed);
  const kernel = [];
  for (let i = 0; i < samples; i++) {
    const v = new THREE.Vector3(rng() * 2 - 1, rng() * 2 - 1, rng() * 0.9 + 0.1).normalize();
    // Pack samples close to the surface: more samples near the centre give
    // crisp contact shadows, fewer far samples give soft occlusion.
    const t = i / samples;
    const scale = 0.12 + 0.88 * t * t;
    kernel.push(v.multiplyScalar(rng() * 0.75 * scale + 0.25 * scale));
  }
  return kernel;
}

/**
 * Screen-space ambient occlusion. It renders view-space normals and depth of
 * the solid scene into a buffer, builds an occlusion texture from it, blurs
 * that texture and multiplies it into the colour buffer. Transparent objects,
 * sprites, particles and the sky shader are left out of the normal pass.
 */
export class AmbientOcclusionPass extends Pass {
  constructor(scene, camera, width = 1, height = 1, options = {}) {
    super();
    this.scene = scene;
    this.camera = camera;
    // Occlusion is soft, so it renders at a fraction of the screen size.
    // This cuts the normal pass, the AO samples and the blur cost by the square
    // of the scale, with almost no visible difference after the blur.
    this.scale = options.scale ?? 0.5;
    this.radius = options.radius ?? 2.5;
    this.bias = options.bias ?? 0.025;
    this.intensity = options.intensity ?? 0.9;
    this.power = options.power ?? 1.9;

    const sw = Math.max(1, Math.floor(width * this.scale));
    const sh = Math.max(1, Math.floor(height * this.scale));

    this.normalMaterial = new THREE.MeshNormalMaterial();
    this.normalTarget = new THREE.WebGLRenderTarget(sw, sh, {
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      depthTexture: new THREE.DepthTexture(sw, sh),
    });
    this.normalTarget.texture.name = 'SSAO.normal';
    this.normalTarget.depthTexture.name = 'SSAO.depth';

    const aoOptions = {
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    };
    this.aoTarget = new THREE.WebGLRenderTarget(sw, sh, aoOptions);
    this.blurTarget = new THREE.WebGLRenderTarget(sw, sh, aoOptions);
    this.aoTarget.texture.name = 'SSAO.ao';
    this.blurTarget.texture.name = 'SSAO.blur';

    this.ssaoMaterial = new THREE.ShaderMaterial({
      defines: { SAMPLES: 16 },
      uniforms: {
        tDepth: { value: this.normalTarget.depthTexture },
        tNormal: { value: this.normalTarget.texture },
        uProjection: { value: new THREE.Matrix4() },
        uInverseProjection: { value: new THREE.Matrix4() },
        uKernel: { value: makeKernel(16) },
        uCameraNear: { value: camera.near },
        uCameraFar: { value: camera.far },
        uRadius: { value: this.radius },
        uBias: { value: this.bias },
        uPower: { value: this.power },
      },
      vertexShader: SSAO_VERTEX,
      fragmentShader: SSAO_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.blurMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tAO: { value: this.aoTarget.texture },
        tDepth: { value: this.normalTarget.depthTexture },
        uTexel: { value: new THREE.Vector2(1 / sw, 1 / sh) },
        uCameraNear: { value: camera.near },
        uCameraFar: { value: camera.far },
      },
      vertexShader: SSAO_VERTEX,
      fragmentShader: BLUR_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tAO: { value: this.blurTarget.texture },
        uIntensity: { value: this.intensity },
      },
      vertexShader: SSAO_VERTEX,
      fragmentShader: COMPOSITE_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.quad = new FullScreenQuad(this.ssaoMaterial);
    this._clearColor = new THREE.Color();
    this._hidden = [];
  }

  setSize(width, height) {
    const sw = Math.max(1, Math.floor(width * this.scale));
    const sh = Math.max(1, Math.floor(height * this.scale));
    this.normalTarget.setSize(sw, sh);
    this.aoTarget.setSize(sw, sh);
    this.blurTarget.setSize(sw, sh);
    this.blurMaterial.uniforms.uTexel.value.set(1 / sw, 1 / sh);
  }

  /** Hide objects that must not write depth or normals in the geometry pass. */
  _hideNonSolid() {
    const hidden = this._hidden;
    hidden.length = 0;
    this.scene.traverse((obj) => {
      if (!obj.visible) return;
      let hide = false;
      if (obj.isMesh) {
        const mat = obj.material;
        hide = !mat || mat.transparent || mat.isShaderMaterial || obj.userData.noAO === true;
      } else if (obj.isSprite || obj.isPoints || obj.isLine) {
        hide = true;
      }
      if (hide) {
        obj.visible = false;
        hidden.push(obj);
      }
    });
  }

  _showHidden() {
    for (let i = 0; i < this._hidden.length; i++) this._hidden[i].visible = true;
    this._hidden.length = 0;
  }

  render(renderer, writeBuffer, readBuffer) {
    const { scene, camera, quad } = this;

    // 1. View-space normals + depth for every solid mesh.
    this._hideNonSolid();
    const prevOverride = scene.overrideMaterial;
    const prevBackground = scene.background;
    const prevFog = scene.fog;
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this._clearColor);

    scene.overrideMaterial = this.normalMaterial;
    scene.background = null;
    scene.fog = null;
    renderer.shadowMap.autoUpdate = false;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(this.normalTarget);
    renderer.render(scene, camera);

    scene.overrideMaterial = prevOverride;
    scene.background = prevBackground;
    scene.fog = prevFog;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.setClearColor(this._clearColor, prevClearAlpha);
    this._showHidden();

    // 2. Occlusion texture.
    const su = this.ssaoMaterial.uniforms;
    su.uProjection.value.copy(camera.projectionMatrix);
    su.uInverseProjection.value.copy(camera.projectionMatrixInverse);
    su.uCameraNear.value = camera.near;
    su.uCameraFar.value = camera.far;
    su.uRadius.value = this.radius;
    su.uBias.value = this.bias;
    su.uPower.value = this.power;

    quad.material = this.ssaoMaterial;
    renderer.setRenderTarget(this.aoTarget);
    quad.render(renderer);

    // 3. Depth-aware blur.
    const bu = this.blurMaterial.uniforms;
    bu.tAO.value = this.aoTarget.texture;
    bu.uCameraNear.value = camera.near;
    bu.uCameraFar.value = camera.far;
    quad.material = this.blurMaterial;
    renderer.setRenderTarget(this.blurTarget);
    quad.render(renderer);

    // 4. Multiply the occlusion into the scene colour.
    const cu = this.compositeMaterial.uniforms;
    cu.tDiffuse.value = readBuffer.texture;
    cu.tAO.value = this.blurTarget.texture;
    cu.uIntensity.value = this.intensity;
    quad.material = this.compositeMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    quad.render(renderer);
  }

  dispose() {
    this.normalTarget.dispose();
    this.normalTarget.depthTexture.dispose();
    this.aoTarget.dispose();
    this.blurTarget.dispose();
    this.normalMaterial.dispose();
    this.ssaoMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this.quad.dispose();
  }
}
