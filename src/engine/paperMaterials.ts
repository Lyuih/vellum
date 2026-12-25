import * as THREE from 'three';
import type { BookRecord, LightMood, PaperType } from '../types';

export interface PaperPreset {
  key: PaperType;
  label: string;
  zhLabel: string;
  tint: string;
  edgeTint: string;
  roughness: number;
  reliefNear: number;
  reliefFar: number;
  cockle: number;
  cloud: number;
  showThrough: number;
  transmit: number;
  /** (inkBlackFloor, inkPitSkip, inkGlossBoost, edgeWarmth) */
  inkParams: [number, number, number, number];
  laid: number;
  flex: number;
  sag: number;
  airy: number;
  ring: number;
  bulk: number;
}

export const PAPER_PRESETS: Record<PaperType, PaperPreset> = {
  news: {
    key: 'news',
    label: 'Newsprint',
    zhLabel: '漫画轻型纸',
    tint: '#e9e6dd',
    edgeTint: '#d4ccbc',
    roughness: 0.9,
    reliefNear: 0.22,
    reliefFar: 0.055,
    cockle: 0.048,
    cloud: 0.42,
    showThrough: 0.068,
    transmit: 0.34,
    inkParams: [0.045, 0.22, 0.04, 0.065],
    laid: 0.0,
    flex: 1.32,
    sag: 1.45,
    airy: 1.55,
    ring: 0.88,
    bulk: 1.08,
  },
  coated: {
    key: 'coated',
    label: 'Coated',
    zhLabel: '铜版彩漫纸',
    tint: '#f4f6f9',
    edgeTint: '#e5e8ed',
    roughness: 0.44,
    reliefNear: 0.032,
    reliefFar: 0.012,
    cockle: 0.018,
    cloud: 0.14,
    showThrough: 0.014,
    transmit: 0.18,
    inkParams: [0.015, 0.02, 0.26, 0.012],
    laid: 0.0,
    flex: 0.78,
    sag: 0.72,
    airy: 0.68,
    ring: 1.2,
    bulk: 0.88,
  },
  antique: {
    key: 'antique',
    label: 'Antique',
    zhLabel: '米黄轻型纸',
    tint: '#efe6d4',
    edgeTint: '#dbcfb7',
    roughness: 0.89,
    reliefNear: 0.26,
    reliefFar: 0.072,
    cockle: 0.045,
    cloud: 0.36,
    showThrough: 0.055,
    transmit: 0.3,
    inkParams: [0.032, 0.24, 0.06, 0.082],
    laid: 0.65,
    flex: 1.15,
    sag: 1.18,
    airy: 1.25,
    ring: 0.94,
    bulk: 1.18,
  },
  wove: {
    key: 'wove',
    label: 'Book Wove',
    zhLabel: '胶版书纸',
    tint: '#eeede8',
    edgeTint: '#ddd8cc',
    roughness: 0.85,
    reliefNear: 0.16,
    reliefFar: 0.038,
    cockle: 0.034,
    cloud: 0.26,
    showThrough: 0.048,
    transmit: 0.28,
    inkParams: [0.024, 0.12, 0.1, 0.036],
    laid: 0.0,
    flex: 1.0,
    sag: 1.0,
    airy: 1.0,
    ring: 1.0,
    bulk: 1.0,
  },
};

const CLEAR_SHADOW_TEX = (() => {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
})();

export interface SharedLightUniforms {
  uDome: { value: THREE.Vector3 };
  uKey: { value: THREE.Vector3 };
  uKeyDir: { value: THREE.Vector3 };
  uLampPos: { value: THREE.Vector3 };
  uLampCol: { value: THREE.Vector3 };
  uLampDir: { value: THREE.Vector3 };
  uLampCone: { value: THREE.Vector2 };
  uEye: { value: THREE.Vector3 };
  /** Real-time 2D projected soft shadow map (R = directional shadow, G = ambient pocket occlusion) */
  uShadowMap: { value: THREE.Texture };
  /** (halfW, halfH, activeFlag, 0) */
  uShadowBounds: { value: THREE.Vector4 };
}

export function createSharedLightUniforms(): SharedLightUniforms {
  return {
    uDome: { value: new THREE.Vector3(0.49, 0.51, 0.54) },
    uKey: { value: new THREE.Vector3(0.75, 0.71, 0.65) },
    uKeyDir: { value: new THREE.Vector3(-0.58, 0.42, 0.72).normalize() },
    uLampPos: { value: new THREE.Vector3(-1.4, 2.2, 4.6) },
    uLampCol: { value: new THREE.Vector3(0, 0, 0) },
    uLampDir: { value: new THREE.Vector3(0.24, -0.35, -0.9).normalize() },
    uLampCone: { value: new THREE.Vector2(-3, -2) },
    uEye: { value: new THREE.Vector3(0, -1.6, 5.2) },
    uShadowMap: { value: CLEAR_SHADOW_TEX },
    uShadowBounds: { value: new THREE.Vector4(1.6, 1.2, 0, 0) },
  };
}

const texCache = new Map<string, THREE.Texture>();

function hash2(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function periodicNoise(x: number, y: number, period: number, seed: number): number {
  const fx = x * period;
  const fy = y * period;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const wrap = (v: number) => ((v % period) + period) % period;
  const p00 = hash2(wrap(x0), wrap(y0), seed);
  const p10 = hash2(wrap(x0 + 1), wrap(y0), seed);
  const p01 = hash2(wrap(x0), wrap(y0 + 1), seed);
  const p11 = hash2(wrap(x0 + 1), wrap(y0 + 1), seed);
  const a = p00 + (p10 - p00) * sx;
  const b = p01 + (p11 - p01) * sx;
  return a + (b - a) * sy;
}

function heightfieldToNormalTexture(
  heights: Float32Array,
  size: number,
  strength: number,
  repeatX: number,
  repeatY: number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const at = (x: number, y: number) => heights[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = at(x - 1, y - 1);
      const t = at(x, y - 1);
      const tr = at(x + 1, y - 1);
      const l = at(x - 1, y);
      const r = at(x + 1, y);
      const bl = at(x - 1, y + 1);
      const b = at(x, y + 1);
      const br = at(x + 1, y + 1);
      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.hypot(dx, dy, dz);
      const idx = (y * size + x) * 4;
      data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 12;
  tex.needsUpdate = true;
  return tex;
}

export interface PaperMapSet {
  /** RG = micro-fiber slopes (0.5 neutral), B = micro height [0..1] (physical scale ~6.4 cm) */
  near: THREE.DataTexture;
  /** RG = broad relief slopes (0.5 neutral), B = pulp cloud thickness [0..1], A = flecks (1=clean, <1=speck) */
  far: THREE.DataTexture;
  /** RG = slow grain-aligned drying cockle slopes (0.5 neutral) */
  cockle: THREE.DataTexture;
}

function getCockleMap(): THREE.DataTexture {
  const key = 'paper-cockle';
  const cached = texCache.get(key);
  if (cached) return cached as THREE.DataTexture;

  const size = 256;
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Gentle drying waves mostly elongated along the vertical paper grain
      h[y * size + x] =
        periodicNoise(u, v * 0.5, 6, 11) +
        0.45 * periodicNoise(u, v * 0.54, 13, 41) +
        0.18 * periodicNoise(u, v * 0.58, 27, 87);
    }
  }
  const data = new Uint8Array(size * size * 4);
  const at = (x: number, y: number) => h[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = (at(x + 1, y) - at(x - 1, y)) * 1.4;
      const sy = (at(x, y + 1) - at(x, y - 1)) * 1.4;
      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round((0.5 + sx) * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round((0.5 + sy) * 255)));
      data[idx + 2] = 255;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  texCache.set(key, tex);
  return tex;
}

/** Synthesize physically calibrated near (micro-fibres) + far (pulp formation & flecks) + cockle maps per paper stock. */
export function getPaperMapSet(paperType: PaperType): PaperMapSet {
  const nearKey = `paper-near:${paperType}`;
  const farKey = `paper-far:${paperType}`;
  const cockle = getCockleMap();
  if (texCache.has(nearKey) && texCache.has(farKey)) {
    return {
      near: texCache.get(nearKey) as THREE.DataTexture,
      far: texCache.get(farKey) as THREE.DataTexture,
      cockle,
    };
  }

  // 1. NEAR map (512x512): crisp microscopic cellulose fibre strands + pits (~6.4 cm physical repeat)
  const nearN = 512;
  const nh = new Float32Array(nearN * nearN);
  for (let y = 0; y < nearN; y++) {
    const v = y / nearN;
    for (let x = 0; x < nearN; x++) {
      const u = x / nearN;
      // Cellulose fibres align predominantly along the machine grain (vertical) with cross-interlacing
      const grainA = periodicNoise(u * 2.4, v * 0.45, 36, 17);
      const grainB = periodicNoise(u * 0.55, v * 2.2, 42, 29);
      const fine = periodicNoise(u, v, 84, 53);
      const micro = periodicNoise(u, v, 168, 71);
      let val: number;
      if (paperType === 'coated') {
        // Ultra-fine clay coating orange-peel micro-polish
        val = 0.5 + (fine - 0.5) * 0.35 + (micro - 0.5) * 0.4;
      } else if (paperType === 'antique') {
        // Long rag fibres + subtle laid wire relief
        const laid = Math.sin(v * Math.PI * 2 * 38) * 0.14;
        val = grainA * 0.28 + grainB * 0.24 + fine * 0.28 + micro * 0.2 + laid;
      } else if (paperType === 'news') {
        // Short groundwood fibre fragments & crisp tooth
        val = grainA * 0.22 + grainB * 0.2 + fine * 0.32 + micro * 0.26;
      } else {
        // Even book wove felt with subtle vertical fibre streaks
        val = grainA * 0.32 + grainB * 0.16 + fine * 0.3 + micro * 0.22;
      }
      nh[y * nearN + x] = Math.max(0, Math.min(1, val));
    }
  }

  const nearData = new Uint8Array(nearN * nearN * 4);
  const atN = (x: number, y: number) => nh[((y + nearN) % nearN) * nearN + ((x + nearN) % nearN)];
  const nearSlopeGain = paperType === 'coated' ? 1.1 : 2.3;
  for (let y = 0; y < nearN; y++) {
    for (let x = 0; x < nearN; x++) {
      const sx = (atN(x + 1, y) - atN(x - 1, y)) * nearSlopeGain;
      const sy = (atN(x, y + 1) - atN(x, y - 1)) * nearSlopeGain;
      const idx = (y * nearN + x) * 4;
      nearData[idx] = Math.max(0, Math.min(255, Math.round((0.5 + sx) * 255)));
      nearData[idx + 1] = Math.max(0, Math.min(255, Math.round((0.5 + sy) * 255)));
      nearData[idx + 2] = Math.round(nh[y * nearN + x] * 255);
      nearData[idx + 3] = 255;
    }
  }
  const near = new THREE.DataTexture(nearData, nearN, nearN, THREE.RGBAFormat);
  near.wrapS = near.wrapT = THREE.RepeatWrapping;
  near.magFilter = THREE.LinearFilter;
  near.minFilter = THREE.LinearMipmapLinearFilter;
  near.generateMipmaps = true;
  near.anisotropy = 12;
  near.needsUpdate = true;

  // 2. FAR map (512x512): broad relief slopes (RG), pulp formation cloudiness (B), organic flecks (A)
  const farN = 512;
  const fh = new Float32Array(farN * farN);
  const cloudArr = new Float32Array(farN * farN);
  for (let y = 0; y < farN; y++) {
    const v = y / farN;
    for (let x = 0; x < farN; x++) {
      const u = x / farN;
      const broad = periodicNoise(u, v, 8, 131) * 0.5 + periodicNoise(u, v, 20, 137) * 0.35 + periodicNoise(u, v, 44, 139) * 0.15;
      const pulp = periodicNoise(u, v, 11, 149) * 0.55 + periodicNoise(u, v, 28, 151) * 0.45;
      fh[y * farN + x] = broad;
      cloudArr[y * farN + x] = pulp;
    }
  }

  const farData = new Uint8Array(farN * farN * 4);
  const atF = (x: number, y: number) => fh[((y + farN) % farN) * farN + ((x + farN) % farN)];
  const hasFlecks = paperType === 'news' || paperType === 'antique';
  for (let y = 0; y < farN; y++) {
    for (let x = 0; x < farN; x++) {
      const sx = (atF(x + 1, y) - atF(x - 1, y)) * 2.2;
      const sy = (atF(x, y + 1) - atF(x, y - 1)) * 2.2;
      let fleck = 1.0;
      if (hasFlecks) {
        const s1 = hash2(x, y, 173);
        const s2 = hash2(x >> 1, y, 179);
        const thresh = paperType === 'news' ? 0.9985 : 0.9991;
        if (s1 > thresh) fleck = 0.84;
        else if (s2 > thresh - 0.0008 && s1 > 0.72) fleck = 0.92;
      }
      const idx = (y * farN + x) * 4;
      farData[idx] = Math.max(0, Math.min(255, Math.round((0.5 + sx) * 255)));
      farData[idx + 1] = Math.max(0, Math.min(255, Math.round((0.5 + sy) * 255)));
      farData[idx + 2] = Math.round(cloudArr[y * farN + x] * 255);
      farData[idx + 3] = Math.round(fleck * 255);
    }
  }
  const far = new THREE.DataTexture(farData, farN, farN, THREE.RGBAFormat);
  far.wrapS = far.wrapT = THREE.RepeatWrapping;
  far.magFilter = THREE.LinearFilter;
  far.minFilter = THREE.LinearMipmapLinearFilter;
  far.generateMipmaps = true;
  far.anisotropy = 12;
  far.needsUpdate = true;

  texCache.set(nearKey, near);
  texCache.set(farKey, far);
  return { near, far, cockle };
}

export interface PageMaterialBundle {
  material: THREE.ShaderMaterial;
  uniforms: Record<string, { value: unknown }>;
  applyPreset: (paperType: PaperType, pageW: number, pageH: number) => void;
}

const WHITE_TEX = (() => {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
})();

/**
 * Dedicated physical book-page ShaderMaterial:
 *  - Double-sided single mesh (front & mirrored back artwork) with true Kubelka-Munk back-side show-through
 *  - Multi-scale paper fibre relief (6.4cm micro-fibres + 20.5cm pulp cloud & flecks + slow grain cockle waves)
 *  - Calibrated room dome + warm upper-left window key + window-proximity falloff + localized reading lamp
 *  - Ink-on-paper physics (offset black floor, micro-pit absorption, GGX satin sheen on coated art stock)
 *  - Warm multi-bounce gutter inter-reflection, subtle outer margin aging, cut-edge catch-light
 *  - Backlit cellulose transmittance when lifted mid-turn, plus smooth eye-adapted highlight shoulder & dithering
 */
export function createPhysicalPageMaterial(
  sharedLight: SharedLightUniforms,
  opts: { isAir: boolean; fixedSide: number; seed: [number, number] },
): PageMaterialBundle {
  const initial = PAPER_PRESETS.wove;
  const maps = getPaperMapSet('wove');

  const uniforms: Record<string, { value: unknown }> = {
    ...sharedLight,
    uMapFront: { value: WHITE_TEX },
    uMapBack: { value: WHITE_TEX },
    uPaperNear: { value: maps.near },
    uPaperFar: { value: maps.far },
    uPaperCockle: { value: maps.cockle },
    uPaperTint: { value: new THREE.Color(initial.tint) },
    uPageSizeCm: { value: new THREE.Vector2(14.0, 20.0) },
    uPaperSeed: { value: new THREE.Vector2(opts.seed[0], opts.seed[1]) },
    uRelief: { value: new THREE.Vector3(initial.reliefNear, initial.reliefFar, initial.cockle) },
    uOptics: { value: new THREE.Vector4(initial.roughness, initial.cloud, initial.showThrough, initial.transmit) },
    uInkParams: { value: new THREE.Vector4(...initial.inkParams) },
    uLaidK: { value: initial.laid },
    uFixedSide: { value: opts.fixedSide }, // +1 right rest, -1 left rest, 0 double-sided air leaf
    uAirLift: { value: 0.0 },
  };

  const vertexShader = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vP;
void main() {
  vUv = uv;
  vN = normalize(normal);
  vP = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

  const fragmentShader = /* glsl */ `
precision highp float;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vP;

uniform vec3 uDome;
uniform vec3 uKey;
uniform vec3 uKeyDir;
uniform vec3 uLampPos;
uniform vec3 uLampCol;
uniform vec3 uLampDir;
uniform vec2 uLampCone;
uniform vec3 uEye;
uniform sampler2D uShadowMap;
uniform vec4 uShadowBounds;

uniform sampler2D uMapFront;
uniform sampler2D uMapBack;
uniform sampler2D uPaperNear;
uniform sampler2D uPaperFar;
uniform sampler2D uPaperCockle;
uniform vec3 uPaperTint;
uniform vec2 uPageSizeCm;
uniform vec2 uPaperSeed;
uniform vec3 uRelief;     // near, far, cockle
uniform vec4 uOptics;     // roughness, cloud, showThrough, transmit
uniform vec4 uInkParams;  // inkBlackFloor, inkPitSkip, inkGlossBoost, edgeWarmth
uniform float uLaidK;
uniform float uFixedSide;
uniform float uAirLift;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Broad soft area-light cosine (velvety shadow transition across curved gutter)
float softCos(float c, float w) {
  return c > w ? c : (c < -w ? 0.0 : (c + w) * (c + w) / (4.0 * w));
}

// Eye-adapted reading lamp tone compression (creamy bright near lamp while keeping rich warm hue)
vec3 lampAdapt(vec3 x) {
  return 1.52 * x / (x + 1.38);
}

// Smooth highlight shoulder (linear to 0.84, gently easing toward 1.0 without dull grey midtone compression)
vec3 paperToneOut(vec3 c) {
  vec3 a = min(c, vec3(0.84)) + 0.16 * (1.0 - exp(-max(vec3(0.0), c - 0.84) / 0.16));
  float m = max(c.r, max(c.g, c.b));
  if (m > 0.84) {
    float t = 0.84 + 0.16 * (1.0 - exp(-(m - 0.84) / 0.16));
    vec3 b = c * (t / m);
    b += (t - b) * 0.34 * (1.0 - t / m);
    c = mix(a, b, smoothstep(0.12, 0.35, 1.0 - min(c.r, min(c.g, c.b)) / m));
  } else {
    c = a;
  }
  c = mix(c * 12.92, 1.055 * pow(max(c, vec3(1e-5)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  return c + (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
}

// GGX microfacet specular glint for coated art paper & ink sheen
float ggxGlint(vec3 n, vec3 l, vec3 v, float rough) {
  vec3 h = normalize(l + v);
  float a = max(0.08, rough * rough);
  float nh = max(0.0, dot(n, h));
  float lh = max(0.12, dot(l, h));
  float d = nh * nh * (a * a - 1.0) + 1.0;
  return (a * a) / (4.0 * d * d * lh * lh * (rough + 0.5));
}

vec3 srgbToLin(vec3 s) {
  return mix(s / 12.92, pow((s + 0.055) / 1.055, vec3(2.4)), step(0.04045, s));
}

void main() {
  bool frontFace = uFixedSide != 0.0 ? true : gl_FrontFacing;
  vec2 uvFace = frontFace ? vUv : vec2(1.0 - vUv.x, vUv.y);
  vec2 uvBack = frontFace ? vec2(1.0 - vUv.x, vUv.y) : vUv;

  // Distance from spine gutter [0 .. 1]
  float uSpine;
  if (uFixedSide > 0.0) uSpine = vUv.x;
  else if (uFixedSide < 0.0) uSpine = 1.0 - vUv.x;
  else uSpine = vUv.x;

  // Sample front artwork + softened 4-tap back-side artwork (true Kubelka-Munk show-through!)
  vec3 artFront = srgbToLin(frontFace ? texture2D(uMapFront, uvFace).rgb : texture2D(uMapBack, uvFace).rgb);
  vec2 blurOff = vec2(0.0014, 0.001);
  vec3 artBack = 0.25 * (
    srgbToLin(frontFace ? texture2D(uMapBack, uvBack + blurOff).rgb : texture2D(uMapFront, uvBack + blurOff).rgb) +
    srgbToLin(frontFace ? texture2D(uMapBack, uvBack - blurOff).rgb : texture2D(uMapFront, uvBack - blurOff).rgb) +
    srgbToLin(frontFace ? texture2D(uMapBack, uvBack + vec2(blurOff.x, -blurOff.y)).rgb : texture2D(uMapFront, uvBack + vec2(blurOff.x, -blurOff.y)).rgb) +
    srgbToLin(frontFace ? texture2D(uMapBack, uvBack + vec2(-blurOff.x, blurOff.y)).rgb : texture2D(uMapFront, uvBack + vec2(-blurOff.x, blurOff.y)).rgb)
  );

  // Physical cm coordinates on the paper roll (using uvFace so left resting page & turning leaf align 1:1!)
  vec2 cm = uvFace * uPageSizeCm + uPaperSeed * 25.0;
  vec4 nearS = texture2D(uPaperNear, cm / 6.4);
  vec4 farS = texture2D(uPaperFar, cm / 20.5);
  vec2 cockleS = texture2D(uPaperCockle, cm / 19.0).rg - 0.5;

  // Surface relief perturbation in tangent frame built from surface normal
  vec3 N0 = normalize(frontFace ? vN : -vN);
  vec3 T = normalize(cross(vec3(0.0, 1.0, 0.0), N0));
  if (length(T) < 0.01) T = vec3(1.0, 0.0, 0.0);
  vec3 B = normalize(cross(N0, T));
  vec2 slope = (nearS.rg - 0.5) * uRelief.x + (farS.rg - 0.5) * uRelief.y + cockleS * uRelief.z;
  vec3 N = normalize(N0 - T * slope.x - B * slope.y);

  // Ink density & physical ink-on-paper albedo
  float frontLuma = dot(artFront, vec3(0.2126, 0.7152, 0.0722));
  float inkAmt = clamp(1.0 - frontLuma, 0.0, 1.0);
  float backInk = clamp(1.0 - dot(artBack, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);

  // Paper base colour: tinted stock * subtle pulp clouding * organic flecks * micro-fibre crest shading
  float cloudMod = 1.0 + (farS.b - 0.5) * uOptics.y * 0.09;
  float fiberMod = 1.0 + (nearS.b - 0.5) * 0.045;
  float laidLine = uLaidK > 0.01 ? (1.0 + sin(cm.y * 18.0) * 0.012 * uLaidK) : 1.0;
  vec3 paperCol = uPaperTint * cloudMod * fiberMod * laidLine * farS.a;

  // Subtle warm natural aging along outer cut margins (fore-edge, head, tail)
  float outerDist = min(1.0 - uSpine, min(vUv.y, 1.0 - vUv.y));
  float edgeWear = clamp(1.0 - outerDist / 0.08, 0.0, 1.0);
  paperCol *= mix(vec3(1.0), vec3(0.965, 0.935, 0.875), edgeWear * edgeWear * uInkParams.w);

  // Offset ink floor & micro-pit refusal (real printed blacks never hit 0.0 LCD void; uncoated pits let whisper of paper breathe)
  vec3 printed = max(artFront, vec3(uInkParams.x));
  float pitSkip = max(0.0, 0.42 - nearS.b) * uInkParams.y * inkAmt * 0.04;
  vec3 albedo = paperCol * printed + paperCol * pitSkip;

  // Back-side print show-through (darkens unprinted areas slightly according to sheet opacity)
  albedo *= 1.0 - uOptics.z * backInk * (1.0 - 0.65 * inkAmt);

  // Crisp 0.1mm cut-edge catch-light along the outer fore-edge lip
  float cutLip = smoothstep(0.992, 0.999, uSpine) * (1.0 - 0.5 * inkAmt);
  albedo += vec3(0.032, 0.03, 0.026) * cutLip;

  // ---- Physical Room + Window + Reading Lamp Lighting ----
  vec3 V = normalize(uEye - vP);
  // Spine gutter sky occlusion (curved V-valley blocks part of the room dome)
  float gutterCrease = exp(-uSpine * 13.5);
  float gutterWide = exp(-uSpine * 4.2);
  float skyOpen = clamp(1.0 - 0.42 * gutterCrease - 0.11 * gutterWide, 0.44, 1.0);

  // Subtle window proximity gradient (upper-left closer to sunlit window is gently brighter)
  float winNear = clamp(1.0 + 0.085 * dot(vP, uKeyDir), 0.78, 1.16);

  // Real-time 2D projected soft turning-leaf shadow + fold-pocket ambient occlusion!
  float turnKeyOcc = 1.0;
  float turnPocketOcc = 1.0;
  if (uFixedSide != 0.0 && uShadowBounds.z > 0.001) {
    vec2 suv = vec2(vP.x / (2.0 * uShadowBounds.x) + 0.5, 0.5 - vP.y / (2.0 * uShadowBounds.y));
    if (suv.x >= 0.0 && suv.x <= 1.0 && suv.y >= 0.0 && suv.y <= 1.0) {
      vec2 sh = texture2D(uShadowMap, suv).rg;
      turnKeyOcc = 1.0 - clamp(sh.r, 0.0, 1.0) * 0.72;
      turnPocketOcc = 1.0 - clamp(sh.g, 0.0, 1.0) * 0.52;
    }
  }

  float rough = clamp(uOptics.x - uInkParams.z * inkAmt + (nearS.b - 0.5) * 0.08, 0.16, 0.96);

  // 1. Room dome diffuse + warm multi-bounce inter-reflection inside the deep spine crease & fold pocket
  float totalSky = skyOpen * turnPocketOcc;
  vec3 E = uDome * totalSky * (0.88 + 0.12 * max(0.0, N.z));
  vec3 gutterBounce = uPaperTint * vec3(1.0, 0.92, 0.8) * ((0.14 * gutterCrease + 0.07 * (1.0 - turnPocketOcc)) * (0.5 + 0.5 * totalSky));

  // 2. Primary window directional key light + subtle coated/ink sheen
  float keyCos = softCos(dot(N, uKeyDir), 0.3);
  float keyOcc = mix(0.55, 1.0, totalSky) * turnKeyOcc;
  vec3 keyLight = uKey * keyCos * keyOcc * winNear;
  E += keyLight;

  // 3. Localized reading desk lamp (warm amber in Lamp mode, cool moonlit lamp in Night mode)
  vec3 lampSpec = vec3(0.0);
  if (uLampCol.r + uLampCol.g + uLampCol.b > 0.001) {
    vec3 toLamp = uLampPos - vP;
    float r2 = max(0.4, dot(toLamp, toLamp));
    float dist = sqrt(r2);
    vec3 L = toLamp / dist;
    float cone = smoothstep(uLampCone.x, uLampCone.y, dot(-L, uLampDir));
    float lCos = softCos(dot(N, L), 0.28);
    vec3 lIrr = uLampCol * (cone * lCos * keyOcc / (r2 * 0.095));
    E += lampAdapt(lIrr);
    float specAmt = (1.0 - rough) * (1.0 - rough) * 0.065;
    lampSpec += lampAdapt(lIrr) * ggxGlint(N, L, V, rough) * specAmt;
  }

  // Subtle coated / ink satin specular reflection from window key light
  float keySpecAmt = (1.0 - rough) * (1.0 - rough) * 0.055;
  vec3 spec = keyLight * ggxGlint(N, uKeyDir, V, rough) * keySpecAmt + lampSpec;

  // 4. Backlit cellulose transmittance when a turning leaf lifts off the stack into the light!
  vec3 trans = vec3(0.0);
  if (uAirLift > 0.005) {
    float backKey = softCos(dot(-N0, uKeyDir), 0.35);
    vec3 backIrr = uDome * 0.35 + uKey * backKey * winNear;
    if (uLampCol.r + uLampCol.g + uLampCol.b > 0.001) {
      vec3 toLamp = uLampPos - vP;
      float r2 = max(0.4, dot(toLamp, toLamp));
      vec3 L = toLamp / sqrt(r2);
      backIrr += lampAdapt(uLampCol * (softCos(dot(-N0, L), 0.3) / (r2 * 0.12)));
    }
    // Filtered through both sides' ink + cloudy pulp thickness
    float thinCloud = clamp(1.0 - (farS.b - 0.5) * uOptics.y * 0.45, 0.65, 1.25);
    vec3 filterCol = uPaperTint * vec3(1.04, 0.96, 0.85) * mix(vec3(1.0), artFront * artBack, 0.82);
    trans = backIrr * filterCol * (uOptics.w * uAirLift * thinCloud * 0.45);
  }

  vec3 col = albedo * (E + gutterBounce) + spec + trans;
  // Subtle warm paper calibration multiplier (matches exact daylight = 1.0 luminance)
  col *= vec3(1.075, 1.058, 1.05);
  gl_FragColor = vec4(paperToneOut(col), 1.0);
}
`;

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    side: opts.isAir ? THREE.DoubleSide : THREE.FrontSide,
    depthWrite: true,
    depthTest: true,
  });

  const applyPreset = (paperType: PaperType, pageW: number, pageH: number) => {
    const p = PAPER_PRESETS[paperType] || PAPER_PRESETS.wove;
    const m = getPaperMapSet(paperType);
    uniforms.uPaperNear.value = m.near;
    uniforms.uPaperFar.value = m.far;
    uniforms.uPaperCockle.value = m.cockle;
    (uniforms.uPaperTint.value as THREE.Color).set(p.tint);
    (uniforms.uPageSizeCm.value as THREE.Vector2).set(pageW * 10, pageH * 10);
    (uniforms.uRelief.value as THREE.Vector3).set(p.reliefNear, p.reliefFar, p.cockle);
    (uniforms.uOptics.value as THREE.Vector4).set(p.roughness, p.cloud, p.showThrough, p.transmit);
    (uniforms.uInkParams.value as THREE.Vector4).set(...p.inkParams);
    uniforms.uLaidK.value = p.laid;
  };

  return { material, uniforms, applyPreset };
}

/** Generate tangent-space normal maps for non-page surfaces (bookcloth, matte desk, paperback cardstock). */
export function getSurfaceNormalMap(kind: 'paper' | 'cloth' | 'desk'): THREE.Texture {
  const key = `normal:${kind}`;
  const cached = texCache.get(key);
  if (cached) return cached;

  const size = 256;
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let val = 0.5;
      if (kind === 'cloth') {
        const warp = Math.sin(u * Math.PI * 2 * 52) * 0.5 + 0.5;
        const weft = Math.sin(v * Math.PI * 2 * 52) * 0.5 + 0.5;
        const checker = ((Math.floor(u * 52) + Math.floor(v * 52)) & 1) === 0;
        const thread = checker ? warp * 0.72 + weft * 0.28 : weft * 0.72 + warp * 0.28;
        const slub = periodicNoise(u, v, 14, 11) * 0.22 + periodicNoise(u, v, 36, 23) * 0.14;
        val = thread * 0.7 + slub;
      } else if (kind === 'paper') {
        val = periodicNoise(u, v, 36, 51) * 0.35 + periodicNoise(u, v, 84, 53) * 0.4 + periodicNoise(u, v, 140, 59) * 0.25;
      } else {
        const broad = periodicNoise(u, v, 10, 41);
        const mid = periodicNoise(u, v, 32, 43);
        const fine = periodicNoise(u, v, 80, 47);
        val = broad * 0.25 + mid * 0.4 + fine * 0.35;
      }
      h[y * size + x] = val;
    }
  }
  const strength = kind === 'cloth' ? 2.0 : kind === 'paper' ? 0.75 : 0.65;
  const rx = kind === 'cloth' ? 3.5 : kind === 'desk' ? 8 : 3.2;
  const ry = kind === 'cloth' ? 5.0 : kind === 'desk' ? 6 : 4.5;
  const tex = heightfieldToNormalTexture(h, size, strength, rx, ry);
  texCache.set(key, tex);
  return tex;
}

/** Generate rich warm European oak albedo + subtle wood-pore normal map for the 3D bookshelf plank. */
export function getOakTextures(): { map: THREE.Texture; normalMap: THREE.Texture } {
  const mapKey = 'oak:map';
  const nrmKey = 'oak:nrm';
  if (texCache.has(mapKey) && texCache.has(nrmKey)) {
    return { map: texCache.get(mapKey)!, normalMap: texCache.get(nrmKey)! };
  }

  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const heights = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const warp = periodicNoise(u, v, 4, 71) * 0.38 + periodicNoise(u, v, 10, 73) * 0.14;
      const cathedral = Math.sin((v * 9.0 + warp * 5.2) * Math.PI * 2) * 0.5 + 0.5;
      const grain = periodicNoise(u * 0.25, v * 2.5, 32, 79);
      const pores = periodicNoise(u * 0.5, v * 4.0, 64, 83);
      const tone = 0.62 + cathedral * 0.22 + (grain - 0.5) * 0.14 - (pores > 0.84 ? 0.1 : 0);

      heights[y * size + x] = cathedral * 0.35 + grain * 0.45 - (pores > 0.84 ? 0.22 : 0);

      const r = Math.max(0, Math.min(255, Math.round(tone * 204)));
      const g = Math.max(0, Math.min(255, Math.round(tone * 160)));
      const b = Math.max(0, Math.min(255, Math.round(tone * 116)));
      const idx = (y * size + x) * 4;
      d[idx] = r;
      d[idx + 1] = g;
      d[idx + 2] = b;
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3.5, 1);
  map.anisotropy = 8;
  map.needsUpdate = true;

  const normalMap = heightfieldToNormalTexture(heights, size, 1.15, 3.5, 1);
  texCache.set(mapKey, map);
  texCache.set(nrmKey, normalMap);
  return { map, normalMap };
}

/** Generate a tactile radial-lit reading desk texture tailored to each lighting mood. */
export function getDeskBackdropTexture(mood: LightMood): THREE.Texture {
  const key = `desk-albedo:${mood}`;
  const cached = texCache.get(key);
  if (cached) return cached;

  const w = 1024;
  const h = 768;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const palettes: Record<LightMood, [string, string, string]> = {
    day: ['#ece7dc', '#dfd8c8', '#cbc2b0'],
    lamp: ['#3d3024', '#2a2118', '#17120d'],
    night: ['#262c37', '#1a1f28', '#101319'],
  };
  const [c0, c1, c2] = palettes[mood];
  const grad = ctx.createRadialGradient(w * 0.44, h * 0.4, w * 0.06, w * 0.5, h * 0.52, w * 0.74);
  grad.addColorStop(0, c0);
  grad.addColorStop(0.55, c1);
  grad.addColorStop(1, c2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const n = (hash2(x, y, 91) - 0.5) * 9 + (hash2(x >> 2, y >> 2, 97) - 0.5) * 6;
      const idx = (y * w + x) * 4;
      d[idx] = Math.max(0, Math.min(255, d[idx] + n));
      d[idx + 1] = Math.max(0, Math.min(255, d[idx + 1] + n));
      d[idx + 2] = Math.max(0, Math.min(255, d[idx + 2] + n));
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  texCache.set(key, tex);
  return tex;
}

/** Generate seamlessly tileable high-detail page-edge stack texture with fine paper sheets and subtle signature variation. */
export function getPageEdgeTexture(paperType: PaperType): THREE.Texture {
  const key = `edge:${paperType}`;
  const cached = texCache.get(key);
  if (cached) return cached;

  const preset = PAPER_PRESETS[paperType] || PAPER_PRESETS.wove;
  const w = 128;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = preset.edgeTint;
  ctx.fillRect(0, 0, w, h);

  for (let y = 0; y < h; y++) {
    const fine = hash2(3, y, 101);
    const fine2 = hash2(17, y, 137);
    // Exact integer cycle counts ensure 100% seamless vertical tiling across arbitrary stack thicknesses
    const sig = Math.sin((y / h) * Math.PI * 2 * 8) * 0.5 + 0.5;
    if (y % 2 === 0) {
      const dark = 0.05 + fine * 0.11 + (1 - sig) * 0.045;
      ctx.fillStyle = `rgba(38, 29, 20, ${dark.toFixed(3)})`;
      ctx.fillRect(0, y, w, 1);
    } else if (fine > 0.45) {
      const bright = (fine - 0.45) * 0.28 + fine2 * 0.06;
      ctx.fillStyle = `rgba(255, 252, 246, ${bright.toFixed(3)})`;
      ctx.fillRect(0, y, w, 1);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 12;
  tex.needsUpdate = true;
  texCache.set(key, tex);
  return tex;
}

/** Tactile horizontal sheet-groove Normal Map for curved open-book page stacks. */
export function getPageEdgeNormalMap(): THREE.Texture {
  const key = 'edge-normal';
  const cached = texCache.get(key);
  if (cached) return cached;

  const size = 256;
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const sheetWave = Math.sin((y / size) * Math.PI * 2 * 84) * 0.5 + 0.5;
    const jitter = (hash2(1, y, 251) - 0.5) * 0.35;
    const sig = Math.sin((y / size) * Math.PI * 2 * 10) * 0.15;
    for (let x = 0; x < size; x++) {
      const micro = (hash2(x >> 1, y, 257) - 0.5) * 0.08;
      h[y * size + x] = Math.max(0, Math.min(1, sheetWave * 0.68 + jitter + sig + micro));
    }
  }
  const tex = heightfieldToNormalTexture(h, size, 1.45, 1, 1);
  texCache.set(key, tex);
  return tex;
}

/** Soft baked ambient-occlusion contact shadow texture tucked beneath the open book on the desk. */
export function getBookContactShadowTexture(): THREE.Texture {
  const key = 'book-contact-ao';
  const cached = texCache.get(key);
  if (cached) return cached;

  const w = 512;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, w, h);

  ctx.save();
  ctx.filter = 'blur(26px)';
  ctx.fillStyle = 'rgba(18, 13, 8, 0.36)';
  ctx.fillRect(58, 56, w - 116, h - 102);
  ctx.restore();

  ctx.save();
  ctx.filter = 'blur(9px)';
  ctx.fillStyle = 'rgba(14, 10, 6, 0.46)';
  ctx.fillRect(68, 66, w - 136, h - 126);
  ctx.restore();

  ctx.save();
  ctx.filter = 'blur(6px)';
  ctx.fillStyle = 'rgba(10, 7, 4, 0.48)';
  ctx.fillRect(w / 2 - 14, 62, 28, h - 120);
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  texCache.set(key, tex);
  return tex;
}

/** Procedural studio room IBL environment map via PMREMGenerator (for shelf books, oak plank, and bindings). */
export function createStudioEnvMap(renderer: THREE.WebGLRenderer, mood: LightMood): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const configs: Record<
    LightMood,
    { wall: string; floor: string; windowCol: string; windowI: number; fillCol: string; fillI: number; ceilCol: string; ceilI: number }
  > = {
    day: {
      wall: '#dcd5c7',
      floor: '#bfb4a0',
      windowCol: '#fff8ea',
      windowI: 3.4,
      fillCol: '#d5e4f7',
      fillI: 1.4,
      ceilCol: '#f6f2e8',
      ceilI: 1.6,
    },
    lamp: {
      wall: '#2b2219',
      floor: '#201811',
      windowCol: '#ffbe6e',
      windowI: 3.8,
      fillCol: '#694e38',
      fillI: 0.75,
      ceilCol: '#4a3624',
      ceilI: 0.85,
    },
    night: {
      wall: '#1b202b',
      floor: '#141820',
      windowCol: '#c6daf5',
      windowI: 2.6,
      fillCol: '#384660',
      fillI: 0.9,
      ceilCol: '#283142',
      ceilI: 0.85,
    },
  };
  const cfg = configs[mood];

  const room = new THREE.Mesh(
    new THREE.BoxGeometry(16, 12, 16),
    new THREE.MeshBasicMaterial({ color: cfg.wall, side: THREE.BackSide }),
  );
  envScene.add(room);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(16, 16),
    new THREE.MeshBasicMaterial({ color: cfg.floor }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -5.9;
  envScene.add(floor);

  const ceil = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 10),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(cfg.ceilCol).multiplyScalar(cfg.ceilI) }),
  );
  ceil.rotation.x = Math.PI / 2;
  ceil.position.set(0, 5.8, 0);
  envScene.add(ceil);

  const windowLight = new THREE.Mesh(
    new THREE.PlaneGeometry(6.5, 5.5),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(cfg.windowCol).multiplyScalar(cfg.windowI) }),
  );
  windowLight.position.set(-5.8, 3.2, 4.5);
  windowLight.lookAt(0, 0, 0);
  envScene.add(windowLight);

  const fillCard = new THREE.Mesh(
    new THREE.PlaneGeometry(6, 5),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(cfg.fillCol).multiplyScalar(cfg.fillI) }),
  );
  fillCard.position.set(6.2, 1.6, 3.2);
  fillCard.lookAt(0, 0, 0);
  envScene.add(fillCard);

  const rt = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  envScene.traverse((o) => {
    if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
    const m = (o as THREE.Mesh).material;
    if (m && !Array.isArray(m)) m.dispose();
  });
  return rt.texture;
}

function isDarkHex(hex: string): boolean {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b < 140;
}

/** Procedural spine texture with crisp book title (upright vertical CJK or classic rotated Latin) and format bands. */
export function makeSpineTexture(book: BookRecord, widthCm: number, heightCm: number): THREE.CanvasTexture {
  const h = 1024;
  const w = Math.max(96, Math.min(360, Math.round((widthCm / Math.max(1, heightCm)) * h)));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const base = book.coverColor || '#344943';
  const dark = isDarkHex(base);
  const ink = dark ? '#f2ebdc' : '#1d1c1a';
  const accent = dark ? '#d9b574' : '#7b2a2a';

  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgba(0,0,0,0.28)');
  grad.addColorStop(0.14, 'rgba(255,255,255,0.08)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.04)');
  grad.addColorStop(0.86, 'rgba(0,0,0,0.08)');
  grad.addColorStop(1, 'rgba(0,0,0,0.3)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  if (book.form === 'paperback') {
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, w, 24);
    ctx.fillRect(0, h - 72, w, 12);
    ctx.fillStyle = ink;
    ctx.globalAlpha = 0.72;
    ctx.font = `600 ${Math.round(Math.min(w * 0.28, 22))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(book.kind === 'comic' ? 'COMIC' : book.kind.toUpperCase(), w / 2, h - 34);
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = accent;
    ctx.fillRect(w * 0.14, 52, w * 0.72, 4);
    ctx.fillRect(w * 0.14, 62, w * 0.72, 1.5);
    ctx.fillRect(w * 0.14, h - 62, w * 0.72, 1.5);
    ctx.fillRect(w * 0.14, h - 52, w * 0.72, 4);
  }

  const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(book.title);
  const family = book.form === 'paperback' ? '"Microsoft YaHei", system-ui, sans-serif' : 'Georgia, "Songti SC", "SimSun", serif';
  ctx.fillStyle = ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  if (hasCjk) {
    const glyphs = [...book.title.trim()].slice(0, 14);
    const maxColH = h * 0.68;
    const step = Math.min(Math.round(w * 0.56), Math.floor(maxColH / Math.max(1, glyphs.length)));
    const fontSize = Math.max(18, Math.min(48, Math.round(step * 0.84)));
    ctx.font = `${book.form === 'paperback' ? 700 : 500} ${fontSize}px ${family}`;
    const totalH = (glyphs.length - 1) * step;
    const startY = h * 0.47 - totalH / 2;
    glyphs.forEach((ch, idx) => {
      ctx.fillText(ch, w / 2, startY + idx * step);
    });
  } else {
    ctx.save();
    ctx.translate(w / 2, h * 0.48);
    ctx.rotate(Math.PI / 2);
    const maxTextW = h * 0.72;
    let fontSize = Math.round(Math.min(w * 0.48, 44));
    ctx.font = `${book.form === 'paperback' ? 700 : 500} ${fontSize}px ${family}`;
    while (fontSize > 16 && ctx.measureText(book.title).width > maxTextW) {
      fontSize -= 2;
      ctx.font = `${book.form === 'paperback' ? 700 : 500} ${fontSize}px ${family}`;
    }
    let label = book.title;
    while (label.length > 4 && ctx.measureText(label + '…').width > maxTextW) {
      label = label.slice(0, -1);
    }
    ctx.fillText(label === book.title ? label : label + '…', 0, 0);
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural minimalist typographic cover for books without a cover image. */
export function makeTypographicCoverTexture(book: BookRecord): THREE.CanvasTexture {
  const w = 640;
  const h = Math.round(w / Math.max(0.55, Math.min(1.1, book.aspect || 0.7)));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const base = book.coverColor || '#344943';
  const dark = isDarkHex(base);
  const ink = dark ? '#f2ebdc' : '#1d1c19';
  const accent = dark ? '#d8b370' : '#7b2a2a';

  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  const groove = ctx.createLinearGradient(0, 0, 44, 0);
  groove.addColorStop(0, 'rgba(0,0,0,0.22)');
  groove.addColorStop(0.42, 'rgba(0,0,0,0.03)');
  groove.addColorStop(0.55, 'rgba(0,0,0,0.26)');
  groove.addColorStop(0.7, 'rgba(255,255,255,0.09)');
  groove.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = groove;
  ctx.fillRect(0, 0, 44, h);

  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  ctx.strokeRect(46, 40, w - 84, h - 80);
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.55;
  ctx.strokeRect(58, 52, w - 108, h - 104);
  ctx.globalAlpha = 1;

  ctx.fillStyle = accent;
  ctx.font = '600 18px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(book.kind.toUpperCase(), w / 2 + 4, 128);

  ctx.fillStyle = ink;
  ctx.font = '500 50px Georgia, "Songti SC", "SimSun", serif';
  const chars = [...book.title];
  const lines: string[] = [];
  let cur = '';
  for (const ch of chars) {
    if (ctx.measureText(cur + ch).width > w - 160 && cur) {
      lines.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) lines.push(cur);
  const startY = h * 0.38 - (Math.min(lines.length, 4) * 62) / 2;
  lines.slice(0, 4).forEach((ln, i) => ctx.fillText(ln, w / 2 + 4, startY + i * 64));

  ctx.fillStyle = accent;
  ctx.fillRect(w / 2 - 40, startY + Math.min(lines.length, 4) * 64 + 20, 80, 2.5);
  if (book.author) {
    ctx.fillStyle = ink;
    ctx.globalAlpha = 0.84;
    ctx.font = '400 26px Georgia, "Songti SC", "SimSun", serif';
    ctx.fillText(book.author, w / 2 + 4, h - 122);
    ctx.globalAlpha = 1;
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}
