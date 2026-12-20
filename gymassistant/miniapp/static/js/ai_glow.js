/**
 * iOS 26 Siri EdgeLight WebGL2 overlay for GYM.assistant.
 *
 * Faithful 4-pass port of `siri-edge-light.html` (SUICEdgeLightMaskMetalLayer +
 * SUIAShockwaveState + SUICIntelligentLightLayer):
 *   1. COLOR (50x109 RGBA8)  — 11 spring-driven light orbs in 4 palette tones
 *   2. GLOW  (402xH RT[0])   — Cardano squircle SDF + 2-lobe 3D-noise flame + burst
 *   3. BLUR  (ping-pong RT)  — 9-tap separable Gaussian (used for dismissalBlur)
 *   4. COMP  (transparent)   — 30-stop radial mask + destOut edge mask compositing
 *
 * Dark theme uses CSS `mix-blend-mode: screen` with exact uBlend==0 Screen math.
 * Light theme uses premultiplied alpha normal blending for crisp visibility.
 */

const NOISE_W = 80;
const NOISE_H = 80;
const NOISE_D = 40;

const MAX_HINT_DURATION = 0.40;
const EDGE_LIGHT_HINT_DELAY = 0.06;
const TOTAL_DURATION = 4.2;
const ABERRATION_FADE_DELAY = 0.47;
const FILL_FINAL_DELAY = 0.05;
const MIN_VISIBLE_MS = 1150;
const DISMISS_MS = 550;

const P = {
  FS: 1.00,
  SR: 0.3084577,
  FO: 1.00,
  DR: 100.0,
  DX: 0.0,
  DY: 0.0,
  CT: 1.00,
  DF: 1.00,
  BO: 0.50,
  NS: 1.00,
  NZ: 1.00,
  NR: 1.00,
  PW: 0.50,
  LS: 1.00,
  LV: 1.00,
  EX: 1.00,
  GN: 2.00,
};

const ORIGINS = {
  side: { burst: [0.75, -0.35], shockUV: [1.00, 0.35], destOutMode: 0 },
  bottom: { burst: [0.00, 1.50], shockUV: [0.50, 1.00], destOutMode: 1 },
};

const PALETTES = {
  apple: [
    0.7334, 0.3921, 1.0000, // CA purple
    0.0000, 0.5884, 1.0000, // CB blue
    1.0000, 0.1765, 0.3333, // CC pink
    1.0000, 0.5767, 0.0000, // CD orange
  ],
  emerald: [
    0.2039, 0.8275, 0.6000, // #34D399
    0.0549, 0.6471, 0.9137, // #0EA5E9
    0.0627, 0.7255, 0.5059, // #10B981
    0.6549, 0.9529, 0.8157, // #A7F3D0
  ],
};

const MASK_LOCATIONS = new Float32Array([
  0, 0.034, 0.069, 0.103, 0.138, 0.172, 0.207, 0.241, 0.276, 0.31,
  0.345, 0.379, 0.414, 0.448, 0.483, 0.517, 0.552, 0.586, 0.621, 0.655,
  0.69, 0.724, 0.759, 0.793, 0.828, 0.862, 0.897, 0.931, 0.966, 1,
]);

const MASK = {
  donutInitial: new Float32Array([
    0, 0, 0, 0, 0, 0.012, 0.035, 0.075, 0.133, 0.224,
    0.333, 0.471, 0.608, 0.729, 0.82, 0.871, 0.875, 0.835, 0.753, 0.639,
    0.506, 0.369, 0.251, 0.153, 0.082, 0.043, 0.02, 0.004, 0, 0,
  ]),
  donutFinal: new Float32Array([
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0.004, 0.035, 0.122, 0.29, 0.525, 0.753, 0.906, 0.976,
    0.996, 0.976, 0.906, 0.761, 0.529, 0.294, 0.122, 0.039, 0.004, 0,
  ]),
  fillInitial: new Float32Array([
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 0.973, 0.894, 0.733, 0.506, 0.263, 0.11, 0.031, 0.008, 0,
  ]),
  fillHint: new Float32Array([
    1, 1, 1, 1, 1, 0.996, 0.992, 0.984, 0.973, 0.953,
    0.922, 0.882, 0.827, 0.757, 0.671, 0.588, 0.49, 0.4, 0.31, 0.231,
    0.165, 0.114, 0.075, 0.047, 0.024, 0.012, 0.004, 0.004, 0, 0,
  ]),
  fillFinal: new Float32Array([
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    0.996, 0.969, 0.894, 0.737, 0.51, 0.282, 0.122, 0.043, 0.008, 0,
  ]),
  edgeInitial: new Float32Array([
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 0.996, 0.984,
    0.937, 0.847, 0.706, 0.506, 0.306, 0.157, 0.067, 0.024, 0, 0,
  ]),
  edgeHint: new Float32Array([
    1, 1, 1, 1, 1, 0.992, 0.984, 0.976, 0.957, 0.929,
    0.89, 0.843, 0.78, 0.706, 0.624, 0.537, 0.443, 0.353, 0.275, 0.204,
    0.145, 0.102, 0.067, 0.039, 0.02, 0.008, 0.004, 0, 0, 0,
  ]),
};
MASK.edgeFinal = MASK.fillFinal;

const GEOMETRY = {
  edge: [{ diameter: 245.98 }, { diameter: 500 }, { diameter: 2899.485374144583 }],
  fill: [{ diameter: 236.46 }, { diameter: 236.46 }, { diameter: 2899.485374144583 }],
  donut: [{ diameter: 279.5 }, { diameter: 2754.4058389352194 }],
};

const FINAL_GEOMETRY = {
  side: { edge: 2899.485374144583, fill: 2899.485374144583, donut: 2754.4058389352194 },
  bottom: { edge: 4981.803496355553, fill: 4981.803496355553, donut: 4732.532455983819 },
};

const SPRING = {
  edgeLight: { response: 1.350, damping: 1.00 },
  donut: { response: 1.2566370614359172, damping: 1.00 },
  mesh: { response: 0.726, damping: 1.00 },
  aberration: { response: 0.531, damping: 0.845 },
  dim: { response: 1.350, damping: 1.00 },
  cancelled: { response: 0.6805, damping: 1.00 },
  cancelledMesh: { response: 0.4083, damping: 1.00 },
  cancelledAberr: { response: 1.2566370614359172, damping: 1.00 },
};

function advanceSpring(x, velocity, target, config, dt) {
  const w = (2 * Math.PI) / config.response;
  const z = config.damping;
  const y = x - target;
  if (Math.abs(z - 1) < 1e-5) {
    const e = Math.exp(-w * dt);
    const c = velocity + w * y;
    return [target + (y + c * dt) * e, (velocity - w * c * dt) * e];
  }
  if (z < 1) {
    const a = z * w;
    const wd = w * Math.sqrt(1 - z * z);
    const e = Math.exp(-a * dt);
    const cs = Math.cos(wd * dt);
    const sn = Math.sin(wd * dt);
    const c = (velocity + a * y) / wd;
    const pos = e * (y * cs + c * sn);
    const nextVel = e * (-a * (y * cs + c * sn) - y * wd * sn + c * wd * cs);
    return [target + pos, nextVel];
  }
  const root = Math.sqrt(z * z - 1);
  const r1 = -w * (z - root);
  const r2 = -w * (z + root);
  const c1 = (velocity - r2 * y) / (r1 - r2);
  const c2 = y - c1;
  const e1 = Math.exp(r1 * dt);
  const e2 = Math.exp(r2 * dt);
  return [target + c1 * e1 + c2 * e2, r1 * c1 * e1 + r2 * c2 * e2];
}

class Spring {
  constructor(v, cfg) {
    this.x = v;
    this.v = 0;
    this.target = v;
    this.cfg = cfg;
  }
  step(dt, cfgOverride) {
    const c = cfgOverride || this.cfg;
    [this.x, this.v] = advanceSpring(this.x, this.v, this.target, c, dt);
    return this.x;
  }
  snap() {
    this.x = this.target;
    this.v = 0;
  }
}

class SpringArray {
  constructor(values, cfg) {
    this.x = new Float32Array(values);
    this.v = new Float32Array(values.length);
    this.target = new Float32Array(values);
    this.cfg = cfg;
  }
  setTarget(values) {
    this.target.set(values);
  }
  step(dt, cfgOverride) {
    const c = cfgOverride || this.cfg;
    for (let i = 0; i < this.x.length; i++) {
      [this.x[i], this.v[i]] = advanceSpring(this.x[i], this.v[i], this.target[i], c, dt);
    }
    return this.x;
  }
  snap() {
    this.x.set(this.target);
    this.v.fill(0);
  }
}

const VERT = `#version 300 es
void main() {
  vec2 uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

const FRAG_COLOR = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform vec2 uRes;
uniform vec2 uLights[11];
uniform vec2 uLightScale;
uniform float uPower;
uniform vec3 uPalette[4];

vec3 paletteColor(int i) {
  vec3 CA = uPalette[0];
  vec3 CB = uPalette[1];
  vec3 CC = uPalette[2];
  vec3 CD = uPalette[3];
  if (i == 0) return CA;  if (i == 1) return CC;  if (i == 2) return CD;
  if (i == 3) return CB;  if (i == 4) return CD;  if (i == 5) return CA;
  if (i == 6) return CC;  if (i == 7) return CB;  if (i == 8) return CC;
  if (i == 9) return CD;  return CA;
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uRes;
  vec2 xy = (uv - 0.5) * uLightScale;
  vec3 acc = uPalette[1];
  for (int i = 0; i < 11; i++) {
    float d = distance(uLights[i], xy);
    float t = clamp(1.0 - d, 0.0, 1.0);
    acc = mix(acc, paletteColor(i), t * t * (3.0 - 2.0 * t));
  }
  acc = min(acc, vec3(1.0));
  float luma = dot(acc, vec3(0.2126, 0.7152, 0.0722));
  acc = mix(vec3(luma), acc, 1.0 + uPower * 0.2) * mix(0.75, 0.7749, uPower);
  fragColor = vec4(acc, 1.0);
}`;

const FRAG_GLOW = `#version 300 es
precision highp float;
precision highp sampler3D;

out vec4 fragColor;

uniform vec2 uRes;
uniform sampler3D uNoise;
uniform sampler2D uColor;

uniform float uTime;
uniform vec2 uBurstCenter;
uniform vec2 uDirection;
uniform float uDirectionRadius;
uniform float uFalloffScale;
uniform float uNoiseRotation;
uniform float uDefaultFlameOpacity;

uniform float uScreenRadiusRatio;
uniform float uFlameScale;
uniform float uBurstOpacity;
uniform float uContrast;

uniform vec2 uNoiseScale;
uniform vec3 uNoiseOffset;

float softClamp(float x) {
  float s = x * x;
  return sqrt(s / (s + 1.0));
}

float appleScreenSDF(vec2 np, float yxRatio, float rr) {
  vec2 p = vec2(np.x, np.y * yxRatio);
  vec2 b = vec2(1.0, yxRatio);
  float r = rr * 1.19086;
  vec2 q = abs(p) - b + r;

  if (min(q.x, q.y) < 0.0) {
    return max(q.x, q.y) - r;
  }
  vec2 w = vec2(abs(q.x - q.y), q.x + q.y - r) / r;
  float X = w.x;
  float Y = (w.y + 0.5) * 0.6665;
  float t = pow(sqrt(abs(Y * Y * Y + X * X)) + X, 1.0 / 3.0) + 1e-7;
  float c = t - Y / t;
  float d = (1.0 - c * c) * 0.5;
  return rr * 0.8409 * sign(w.y - d) * length(w - vec2(c, d));
}

float maskForEdgeLight(vec2 np, float yxRatio, float rr,
                       float falloff, float flameScale, float noise) {
  float sdf = appleScreenSDF(np, yxRatio, rr);
  float dist = max(0.0, sdf * -flameScale);
  float a = noise * falloff;

  float lobe1 = clamp(pow(max(1e-4, 4.0 - 2.0 * a), -60.0 * (dist - 0.05 * a)), 0.0, 1.0);
  float k = mix(0.7, 1.2, falloff);
  float lobe2 = exp2((k * 90.0 - 120.0) * dist) - k * 0.05 * max(0.0, 1.0 - 4.0 * dist);

  return (noise + 0.7) * softClamp(lobe1 * 0.8) + (noise * 2.0) * softClamp(lobe2);
}

void main() {
  vec2 fragXY = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 uv = fragXY / uRes;
  vec2 np = uv * 2.0 - 1.0;
  float yxRatio = uRes.y / uRes.x;

  vec3 texOff = vec3(uv * uNoiseScale, 0.0) + uNoiseOffset;
  vec2 noiseCtr = uNoiseOffset.xy + uNoiseScale * 0.5;
  float cs = cos(uNoiseRotation);
  float sn = sin(uNoiseRotation);
  vec2 rel = texOff.xy - noiseCtr;
  vec2 rot = noiseCtr + vec2(cs, sn) * rel.x + vec2(-sn, cs) * rel.y;
  float noise = texture(uNoise, vec3(rot, texOff.z)).r;

  float burstGlow;
  float flameBoost;
  if (uTime < 9.9) {
    vec2 buv = uv - 0.5;
    buv.y *= yxRatio;
    float k = (uTime - 0.08331) * 0.5;
    float bi = 2.0 * max(0.0, 0.333 * pow(max(0.0, 1.0 - k * k), 15.0));
    float wave = (length(buv - uBurstCenter) - uTime * 7.199) * 3.0;
    float ring = wave < 0.0 ? 1.0 : pow(max(0.0, 1.0 - wave * wave), 2.0);
    flameBoost = (bi + 1.0) * ring;
    burstGlow = ring * bi;
  } else {
    flameBoost = uDefaultFlameOpacity;
    burstGlow = 0.0;
  }

  vec2 dv = np - uDirection;
  dv.y *= yxRatio;
  float dirFalloff = clamp(uDirectionRadius - 0.15 * dot(dv, dv), 0.0, 1.0);
  float falloff = uFalloffScale * dirFalloff;

  float mask = maskForEdgeLight(np, yxRatio, uScreenRadiusRatio, falloff, uFlameScale, noise);

  float v = clamp(mask, 0.0, 1.0) * flameBoost + uBurstOpacity * burstGlow;
  v *= 0.8;
  float gain = min(1.1, noise * noise * 1.7 * flameBoost * uFalloffScale + 0.6);
  vec2 m = vec2(gain * v, uContrast * v);

  vec3 color = texture(uColor, vec2(uv.x, 1.0 - uv.y)).rgb;
  float a = clamp(m.y, 0.0, 1.0);
  fragColor = vec4(color * m.x * a, a);
}`;

const FRAG_BLUR = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D uSrc;
uniform vec2 uStep;

const float W[3] = float[3](0.2270270270, 0.3162162162, 0.0702702703);
const float O[3] = float[3](0.0, 1.3846153846, 3.2307692308);

void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uSrc, 0));
  vec4 acc = texture(uSrc, uv) * W[0];
  for (int i = 1; i < 3; i++) {
    acc += texture(uSrc, uv + uStep * O[i]) * W[i];
    acc += texture(uSrc, uv - uStep * O[i]) * W[i];
  }
  fragColor = acc;
}`;

const FRAG_COMP = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D uGlow;
uniform sampler2D uColor;
uniform sampler2D uDestOut;
uniform sampler2D uDestOutBottom;
uniform int uDestOutMode;
uniform vec2 uRes;
uniform vec2 uPointSize;
uniform float uExposure;
uniform float uGain;
uniform int uLightMode;
uniform float uGlobalAlpha;

uniform vec2 uEdgeCenter;
uniform vec2 uFillCenter;
uniform float uEdgeOuterRadius;
uniform float uFillOuterRadius;
uniform float uEdgeProfile[30];
uniform float uFillProfile[30];
uniform float uMaskLocations[30];
uniform float uEdgeIntensity;
uniform float uFillIntensity;

float profile30(float x, int which) {
  x = clamp(x, 0.0, 1.0);
  int i = 28;
  for (int j = 0; j < 29; j++) {
    if (x <= uMaskLocations[j + 1]) {
      i = j;
      break;
    }
  }
  float f = (x - uMaskLocations[i]) / max(uMaskLocations[i + 1] - uMaskLocations[i], 0.00001);
  float a = which == 0 ? uEdgeProfile[i] : uFillProfile[i];
  float b = which == 0 ? uEdgeProfile[i + 1] : uFillProfile[i + 1];
  return mix(a, b, f);
}

vec3 fillFilter(vec3 c) {
  c += vec3(0.5);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, 2.0);
  c = (c - 0.5) * 2.22 + 0.5;
  return c;
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uRes;
  vec2 sampleUV = vec2(uv.x, 1.0 - uv.y);
  vec2 point = uv * uPointSize;

  float edgeMask = profile30(length(point - uEdgeCenter) / max(uEdgeOuterRadius, 0.001), 0);
  float fillMask = profile30(length(point - uFillCenter) / max(uFillOuterRadius, 0.001), 1);

  vec3 intelligent = texture(uColor, sampleUV).rgb;
  vec3 fillColor = fillFilter(intelligent);
  vec4 glow = texture(uGlow, sampleUV);
  float edgeAlpha = clamp(glow.a * edgeMask * uEdgeIntensity, 0.0, 1.0);

  float destOutAlpha = uDestOutMode == 1
    ? texture(uDestOutBottom, uv).a
    : texture(uDestOut, uv).a;
  float fillAlpha = clamp(fillMask * uFillIntensity * (1.0 - destOutAlpha), 0.0, 1.0);

  vec3 edgeColor = glow.a > 0.001 ? glow.rgb / glow.a * uGain : glow.rgb;

  if (uLightMode == 0) {
    vec3 light = fillColor * fillAlpha;
    light = light + edgeColor * edgeAlpha * (1.0 - clamp(light, 0.0, 1.0));
    light = clamp(light * uExposure * uGlobalAlpha, 0.0, 1.0);
    fragColor = vec4(light, 1.0);
  } else {
    float aFill = clamp(fillAlpha * 0.78, 0.0, 1.0);
    vec3 outRgb = clamp(fillColor, 0.0, 1.0) * aFill;
    float outA = aFill;
    vec3 eCol = clamp(intelligent * 1.15 + 0.12, 0.0, 1.0);
    float aEdge = clamp(edgeAlpha * 0.88, 0.0, 1.0);
    outRgb = eCol * aEdge + outRgb * (1.0 - aEdge);
    outA = aEdge + outA * (1.0 - aEdge);
    fragColor = vec4(outRgb * uGlobalAlpha, outA * uGlobalAlpha);
  }
}`;

let engine = null;
let assetsPromise = null;
let loadedAssets = null;
let paletteName = 'apple';
let originMode = 'side';
let activeRun = null;

const reducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${url}`));
    img.src = url;
  });
}

function assetUrl(name) {
  return new URL(`../assets/siri/${name}`, import.meta.url).href;
}

export function preloadAiGlow() {
  if (assetsPromise) return assetsPromise;
  assetsPromise = Promise.all([
    fetch(assetUrl('noise.bin')).then((r) => {
      if (!r.ok) throw new Error(`noise.bin HTTP ${r.status}`);
      return r.arrayBuffer();
    }),
    fetch(assetUrl('physics.bin')).then((r) => {
      if (!r.ok) throw new Error(`physics.bin HTTP ${r.status}`);
      return r.arrayBuffer();
    }),
    loadImage(assetUrl('destout-side.png')),
    loadImage(assetUrl('destout-bottom.png')),
  ])
    .then(([noiseBuf, physicsBuf, destSide, destBottom]) => {
      const noiseBytes = new Uint8Array(noiseBuf);
      if (noiseBytes.length !== NOISE_W * NOISE_H * NOISE_D) {
        throw new Error(`Invalid noise.bin length: ${noiseBytes.length}`);
      }
      const header = new DataView(physicsBuf, 0, 8);
      const frameCount = header.getUint32(0, true);
      const floatsPerFrame = header.getUint32(4, true);
      const frames = new Float32Array(physicsBuf, 8, frameCount * floatsPerFrame);
      loadedAssets = { noiseBytes, frameCount, floatsPerFrame, frames, destSide, destBottom };
      if (engine && !engine.assetsUploaded) engine.uploadAssets(loadedAssets);
      return loadedAssets;
    })
    .catch((err) => {
      console.warn('[ai_glow] asset preload failed:', err);
      assetsPromise = null;
      return null;
    });
  return assetsPromise;
}

function createEngine() {
  const cv = document.createElement('canvas');
  cv.className = 'ai-glow-canvas';
  cv.setAttribute('aria-hidden', 'true');
  document.body.appendChild(cv);

  const gl = cv.getContext('webgl2', {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
  });
  if (!gl) {
    cv.remove();
    return null;
  }

  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error('[ai_glow] shader error:', gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  };

  const vs = compile(gl.VERTEX_SHADER, VERT);
  if (!vs) {
    cv.remove();
    return null;
  }

  const makeProgram = (fragSrc, names) => {
    const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    if (!fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('[ai_glow] link error:', gl.getProgramInfoLog(prog));
      gl.deleteProgram(prog);
      gl.deleteShader(fs);
      return null;
    }
    const u = {};
    for (const n of names) {
      const isArr =
        n === 'uLights' || n === 'uPalette' || n.endsWith('Profile') || n === 'uMaskLocations';
      u[n] = gl.getUniformLocation(prog, isArr ? `${n}[0]` : n);
    }
    return { prog, u };
  };

  const COLOR = makeProgram(FRAG_COLOR, ['uRes', 'uLights', 'uLightScale', 'uPower', 'uPalette']);
  const GLOW = makeProgram(FRAG_GLOW, [
    'uRes', 'uNoise', 'uColor', 'uTime', 'uBurstCenter', 'uDirection', 'uDirectionRadius',
    'uFalloffScale', 'uNoiseRotation', 'uDefaultFlameOpacity', 'uScreenRadiusRatio',
    'uFlameScale', 'uBurstOpacity', 'uContrast', 'uNoiseScale', 'uNoiseOffset',
  ]);
  const BLUR = makeProgram(FRAG_BLUR, ['uSrc', 'uStep']);
  const COMP = makeProgram(FRAG_COMP, [
    'uGlow', 'uColor', 'uDestOut', 'uDestOutBottom', 'uDestOutMode', 'uRes', 'uPointSize',
    'uExposure', 'uGain', 'uLightMode', 'uGlobalAlpha', 'uEdgeCenter', 'uFillCenter',
    'uEdgeOuterRadius', 'uFillOuterRadius', 'uEdgeProfile', 'uFillProfile', 'uMaskLocations',
    'uEdgeIntensity', 'uFillIntensity',
  ]);

  if (!COLOR || !GLOW || !BLUR || !COMP) {
    cv.remove();
    return null;
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  // Texture units: 0=3D noise, 2/3=Edge ping-pong RT, 4=COLOR_RT (50x109), 5=destOut side, 6=destOut bottom
  const noiseTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, noiseTex);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);

  const make2DPlaceholder = (unit) => {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 0]));
    return tex;
  };

  const destOutSideTex = make2DPlaceholder(5);
  const destOutBottomTex = make2DPlaceholder(6);

  const COLOR_RT = { tex: gl.createTexture(), fbo: gl.createFramebuffer() };
  gl.activeTexture(gl.TEXTURE4);
  gl.bindTexture(gl.TEXTURE_2D, COLOR_RT.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 50, 109, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, COLOR_RT.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, COLOR_RT.tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  const hasHalfFloat = Boolean(
    gl.getExtension('EXT_color_buffer_half_float') || gl.getExtension('EXT_color_buffer_float'),
  );
  let useHalfFloat = hasHalfFloat;

  const RT = [0, 1].map(() => ({ tex: gl.createTexture(), fbo: gl.createFramebuffer() }));
  let rtW = 0;
  let rtH = 0;

  const ensureRT = (w, h) => {
    if (w === rtW && h === rtH) return;
    rtW = w;
    rtH = h;
    const alloc = (half) => {
      let ok = true;
      RT.forEach((rt, i) => {
        gl.activeTexture(gl.TEXTURE2 + i);
        gl.bindTexture(gl.TEXTURE_2D, rt.tex);
        if (half) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt.tex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) ok = false;
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return ok;
    };
    if (useHalfFloat && !alloc(true)) {
      useHalfFloat = false;
      alloc(false);
    } else if (!useHalfFloat) {
      alloc(false);
    }
  };

  gl.useProgram(GLOW.prog);
  gl.uniform1i(GLOW.u.uNoise, 0);
  gl.uniform1i(GLOW.u.uColor, 4);
  gl.useProgram(BLUR.prog);
  gl.uniform1i(BLUR.u.uSrc, 2);
  gl.useProgram(COMP.prog);
  gl.uniform1i(COMP.u.uColor, 4);
  gl.uniform1i(COMP.u.uDestOut, 5);
  gl.uniform1i(COMP.u.uDestOutBottom, 6);
  gl.uniform1fv(COMP.u.uMaskLocations, MASK_LOCATIONS);

  const obj = {
    cv,
    gl,
    vao,
    COLOR,
    GLOW,
    BLUR,
    COMP,
    COLOR_RT,
    RT,
    ensureRT,
    assetsUploaded: false,
    frameCount: 0,
    floatsPerFrame: 0,
    frames: null,
    rafId: 0,
    lastMs: 0,
    clock: 0,
    burstClock: 99,
    state: 'initial',
    stateEnteredAt: 0,
    noiseOffset: new Float32Array(3),
    noiseRot: 0,
    lights: new Float32Array(22),
    physicsPower: 0,
    physicsNoiseReducer: 0,
    startedAtMs: 0,
    dismissStartMs: 0,
    pendingFinish: false,
    dismissing: false,
    refW: 402,
    refH: 874,
    S: {
      edgeProfile: new SpringArray(MASK.edgeInitial, SPRING.donut),
      fillProfile: new SpringArray(MASK.fillInitial, SPRING.donut),
      donutProfile: new SpringArray(MASK.donutInitial, SPRING.donut),
      edgeRadius: new Spring(GEOMETRY.edge[0].diameter * 0.5, SPRING.donut),
      fillRadius: new Spring(GEOMETRY.fill[0].diameter * 0.5, SPRING.donut),
      donutRadius: new Spring(GEOMETRY.donut[0].diameter * 0.5, SPRING.donut),
      edgeOutset: new Spring(201.24, SPRING.donut),
      fillOutset: new Spring(201.24, SPRING.donut),
      donutOutset: new Spring(201.24, SPRING.donut),
      edge: new Spring(1, SPRING.edgeLight),
      fill: new Spring(1, SPRING.edgeLight),
      mesh: new Spring(0, SPRING.mesh),
      aberration: new Spring(1, SPRING.aberration),
      dim: new Spring(0, SPRING.dim),
    },
    uploadAssets(assets) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, noiseTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, NOISE_W, NOISE_H, NOISE_D, 0,
        gl.RED, gl.UNSIGNED_BYTE, assets.noiseBytes);

      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, destOutSideTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, assets.destSide);

      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, destOutBottomTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, assets.destBottom);

      this.frameCount = assets.frameCount;
      this.floatsPerFrame = assets.floatsPerFrame;
      this.frames = assets.frames;
      this.assetsUploaded = true;
    },
    setMaskTarget(kind, profile, radius, outset) {
      this.S[`${kind}Profile`].setTarget(profile);
      this.S[`${kind}Radius`].target = radius;
      this.S[`${kind}Outset`].target = outset;
    },
    finalDiameter(layer) {
      return FINAL_GEOMETRY[originMode === 'bottom' ? 'bottom' : 'side'][layer];
    },
    enterState(next, snap = false) {
      if (this.state === next && !snap) return;
      this.lastMs = performance.now();
      if ((next === 'hint' || next === 'final') && (this.state === 'initial' || this.state === 'cancelled')) {
        this.burstClock = 0;
        this.clock = 0;
        this.noiseOffset.fill(0);
        this.noiseRot = 0;
      }
      if (next === 'initial' || next === 'cancelled') this.burstClock = 99;
      this.state = next;
      this.stateEnteredAt = this.clock;

      if (next === 'initial') {
        this.setMaskTarget('edge', MASK.edgeInitial, GEOMETRY.edge[0].diameter * 0.5, 201.24);
        this.setMaskTarget('fill', MASK.fillInitial, GEOMETRY.fill[0].diameter * 0.5, 201.24);
        this.setMaskTarget('donut', MASK.donutInitial, GEOMETRY.donut[0].diameter * 0.5, 201.24);
        this.S.edge.target = 1;
        this.S.fill.target = 1;
        this.S.aberration.target = 1;
        this.S.mesh.target = 0;
        this.S.dim.target = 0;
      } else if (next === 'hint') {
        this.setMaskTarget('fill', MASK.fillHint, GEOMETRY.fill[1].diameter * 0.5, 201.24);
        this.setMaskTarget('donut', MASK.donutInitial, GEOMETRY.donut[0].diameter * 0.5, 201.24);
        this.S.edge.target = 1;
        this.S.fill.target = 1;
        this.S.aberration.target = 1;
        this.S.mesh.target = 1;
        this.S.dim.target = 1;
      } else if (next === 'final') {
        this.setMaskTarget('edge', MASK.edgeFinal, this.finalDiameter('edge') * 0.5, 0);
        this.setMaskTarget('fill', MASK.fillFinal, this.finalDiameter('fill') * 0.5, 0);
        this.setMaskTarget('donut', MASK.donutFinal, this.finalDiameter('donut') * 0.5, 0);
        this.S.edge.target = 1;
        this.S.fill.target = 1;
        this.S.aberration.target = 1;
        this.S.mesh.target = 1;
        this.S.dim.target = 1;
      } else {
        this.setMaskTarget('edge', MASK.edgeInitial, GEOMETRY.edge[0].diameter * 0.5, 201.24);
        this.setMaskTarget('fill', MASK.fillInitial, GEOMETRY.fill[0].diameter * 0.5, 201.24);
        this.setMaskTarget('donut', MASK.donutInitial, GEOMETRY.donut[0].diameter * 0.5, 201.24);
        this.S.edge.target = 0;
        this.S.fill.target = 0;
        this.S.aberration.target = 0;
        this.S.mesh.target = 0;
        this.S.dim.target = 0;
      }

      if (snap) {
        for (const k in this.S) this.S[k].snap();
      }
    },
    updateLights(t) {
      if (!this.frames || this.frameCount < 2) return;
      const frame = Math.max(0, Math.min(this.frameCount - 1.001, t * 120));
      const a = Math.floor(frame);
      const b = Math.min(a + 1, this.frameCount - 1);
      const f = frame - a;
      const oa = a * this.floatsPerFrame;
      const ob = b * this.floatsPerFrame;
      for (let i = 0; i < 22; i++) {
        this.lights[i] = this.frames[oa + i] + (this.frames[ob + i] - this.frames[oa + i]) * f;
      }
      this.physicsPower = this.frames[oa + 22] + (this.frames[ob + 22] - this.frames[oa + 22]) * f;
      this.physicsNoiseReducer = this.frames[oa + 27] + (this.frames[ob + 27] - this.frames[oa + 27]) * f;
    },
    resize() {
      const r = this.cv.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(r.width * dpr));
      const h = Math.max(1, Math.round(r.height * dpr));
      if (this.cv.width !== w || this.cv.height !== h) {
        this.cv.width = w;
        this.cv.height = h;
      }
      this.refW = 402;
      this.refH = Math.min(1000, Math.max(402, Math.round(402 * (h / w))));
    },
    centerForOutset(outset, shockSourceUV) {
      const source = [shockSourceUV[0] * this.refW, shockSourceUV[1] * this.refH];
      if (shockSourceUV[0] <= 0.001 || shockSourceUV[0] >= 0.999) {
        const outward = shockSourceUV[0] < 0.5 ? -1 : 1;
        source[0] += outward * outset;
      } else if (shockSourceUV[1] <= 0.001 || shockSourceUV[1] >= 0.999) {
        const outward = shockSourceUV[1] < 0.5 ? -1 : 1;
        source[1] += outward * outset;
      }
      return source;
    },
    loopTime(t) {
      const scaled = t * P.LV;
      if (scaled <= TOTAL_DURATION) return scaled;
      const minT = 0.6;
      const span = TOTAL_DURATION - minT;
      const cycle = (scaled - minT) % (span * 2);
      return cycle <= span ? minT + cycle : TOTAL_DURATION - (cycle - span);
    },
    beginDismiss() {
      if (this.dismissing) return;
      this.dismissing = true;
      this.dismissStartMs = performance.now();
      this.enterState('cancelled');
    },
    stop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      this.dismissing = false;
      this.pendingFinish = false;
      this.cv.style.display = 'none';
      const glCtx = this.gl;
      glCtx.bindFramebuffer(glCtx.FRAMEBUFFER, null);
      glCtx.clearColor(0, 0, 0, 0);
      glCtx.clear(glCtx.COLOR_BUFFER_BIT);
    },
    renderFrame(nowMs) {
      if (!this.assetsUploaded) {
        this.rafId = requestAnimationFrame((ms) => this.renderFrame(ms));
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastMs) / 1000));
      this.lastMs = nowMs;
      this.clock += dt;
      this.burstClock += dt;

      if (this.pendingFinish && !this.dismissing && nowMs - this.startedAtMs >= MIN_VISIBLE_MS) {
        this.beginDismiss();
      }

      const elapsed = this.clock - this.stateEnteredAt;
      for (const k in this.S) {
        let cfg = null;
        if (this.state === 'cancelled') {
          cfg = k === 'aberration' ? SPRING.cancelledAberr
            : k === 'mesh' ? SPRING.cancelledMesh
            : (k === 'edge' || k === 'fill' || k === 'dim') ? SPRING.cancelled : null;
        }
        this.S[k].step(dt, cfg);
      }

      if (
        this.state === 'hint' &&
        elapsed >= EDGE_LIGHT_HINT_DELAY &&
        this.S.edgeRadius.target !== GEOMETRY.edge[1].diameter * 0.5
      ) {
        this.setMaskTarget('edge', MASK.edgeHint, GEOMETRY.edge[1].diameter * 0.5, 125);
      }
      if (this.state === 'final' && elapsed >= FILL_FINAL_DELAY && this.S.fill.target !== 0) {
        this.S.fill.target = 0;
      }
      if (this.state === 'final' && elapsed >= ABERRATION_FADE_DELAY && this.S.aberration.target !== 0) {
        this.S.aberration.target = 0;
      }
      if (this.state === 'hint' && elapsed > MAX_HINT_DURATION) {
        this.enterState('final');
      }

      let globalAlpha = 1.0;
      let sigma = 0.0;
      if (this.dismissing) {
        const dp = Math.min(1, (nowMs - this.dismissStartMs) / DISMISS_MS);
        const eased = 1 - Math.pow(1 - dp, 3);
        globalAlpha = 1 - eased;
        sigma = eased * 28.0;
        if (dp >= 1) {
          this.stop();
          return;
        }
      }

      this.resize();
      this.updateLights(this.loopTime(this.clock));

      const power = Math.max(0, Math.min(1, this.physicsPower * (P.PW / 0.5)));
      const noiseStep = this.physicsNoiseReducer * dt * P.NZ;
      this.noiseOffset[0] = (this.noiseOffset[0] + 0.007 * noiseStep + 1) % 1;
      this.noiseOffset[1] = (this.noiseOffset[1] - 0.011 * noiseStep + 1) % 1;
      this.noiseOffset[2] = (this.noiseOffset[2] + (0.06 + power * 0.1675) * noiseStep + 1) % 1;
      this.noiseRot = (this.noiseRot - 0.1 * power * power * dt * P.NR + Math.PI * 2) % (Math.PI * 2);

      const glCtx = this.gl;
      const W = this.cv.width;
      const H = this.cv.height;
      const rw = this.refW;
      const rh = this.refH;
      const origin = ORIGINS[originMode] || ORIGINS.side;
      const lightScaleX = (1.5 / (rh / rw)) * P.LS;
      const lightScaleY = 1.5 * P.LS;
      const pal = PALETTES[paletteName] || PALETTES.apple;

      glCtx.bindVertexArray(this.vao);
      glCtx.disable(glCtx.BLEND);

      // 1) COLOR pass (50x109)
      glCtx.bindFramebuffer(glCtx.FRAMEBUFFER, this.COLOR_RT.fbo);
      glCtx.viewport(0, 0, 50, 109);
      glCtx.useProgram(this.COLOR.prog);
      glCtx.uniform2f(this.COLOR.u.uRes, 50, 109);
      glCtx.uniform2fv(this.COLOR.u.uLights, this.lights);
      glCtx.uniform2f(this.COLOR.u.uLightScale, lightScaleX, lightScaleY);
      glCtx.uniform1f(this.COLOR.u.uPower, power);
      glCtx.uniform3fv(this.COLOR.u.uPalette, pal);
      glCtx.drawArrays(glCtx.TRIANGLES, 0, 3);

      // 2) GLOW pass (rw x rh)
      this.ensureRT(rw, rh);
      glCtx.bindFramebuffer(glCtx.FRAMEBUFFER, this.RT[0].fbo);
      glCtx.viewport(0, 0, rw, rh);
      glCtx.useProgram(this.GLOW.prog);
      glCtx.uniform2f(this.GLOW.u.uRes, rw, rh);
      glCtx.uniform1f(this.GLOW.u.uTime, this.burstClock);
      glCtx.uniform2f(this.GLOW.u.uBurstCenter, origin.burst[0], origin.burst[1]);
      glCtx.uniform2f(this.GLOW.u.uDirection, P.DX, P.DY);
      glCtx.uniform1f(this.GLOW.u.uDirectionRadius, P.DR);
      glCtx.uniform1f(this.GLOW.u.uFalloffScale, P.FO);
      glCtx.uniform1f(this.GLOW.u.uNoiseRotation, this.noiseRot);
      glCtx.uniform1f(this.GLOW.u.uDefaultFlameOpacity, P.DF * Math.max(0, this.S.edge.x));
      glCtx.uniform1f(this.GLOW.u.uScreenRadiusRatio, P.SR);
      glCtx.uniform1f(this.GLOW.u.uFlameScale, P.FS);
      glCtx.uniform1f(this.GLOW.u.uBurstOpacity, P.BO);
      glCtx.uniform1f(this.GLOW.u.uContrast, P.CT);
      glCtx.uniform2f(this.GLOW.u.uNoiseScale, 0.229977116 * P.NS, 0.5 * P.NS);
      glCtx.uniform3fv(this.GLOW.u.uNoiseOffset, this.noiseOffset);
      glCtx.drawArrays(glCtx.TRIANGLES, 0, 3);

      // 3) BLUR ping-pong (dismissalBlur)
      const passes = sigma < 0.5 ? 0 : Math.min(5, Math.ceil(sigma / 8));
      let src = 0;
      if (passes) {
        const step = sigma / (2.0 * Math.sqrt(passes));
        glCtx.useProgram(this.BLUR.prog);
        for (let i = 0; i < passes * 2; i++) {
          const dst = src ^ 1;
          glCtx.bindFramebuffer(glCtx.FRAMEBUFFER, this.RT[dst].fbo);
          glCtx.viewport(0, 0, rw, rh);
          glCtx.uniform1i(this.BLUR.u.uSrc, 2 + src);
          glCtx.uniform2f(this.BLUR.u.uStep, i % 2 ? 0 : step / rw, i % 2 ? step / rh : 0);
          glCtx.drawArrays(glCtx.TRIANGLES, 0, 3);
          src = dst;
        }
      }

      // 4) COMP pass (screen overlay)
      const isLight = document.documentElement.dataset.theme === 'light';
      glCtx.bindFramebuffer(glCtx.FRAMEBUFFER, null);
      glCtx.viewport(0, 0, W, H);
      glCtx.clearColor(0, 0, 0, 0);
      glCtx.clear(glCtx.COLOR_BUFFER_BIT);
      glCtx.useProgram(this.COMP.prog);
      glCtx.uniform1i(this.COMP.u.uGlow, 2 + src);
      glCtx.uniform1i(this.COMP.u.uDestOutMode, origin.destOutMode);
      glCtx.uniform2f(this.COMP.u.uRes, W, H);
      glCtx.uniform2f(this.COMP.u.uPointSize, rw, rh);
      glCtx.uniform1f(this.COMP.u.uExposure, P.EX);
      glCtx.uniform1f(this.COMP.u.uGain, P.GN);
      glCtx.uniform1i(this.COMP.u.uLightMode, isLight ? 1 : 0);
      glCtx.uniform1f(this.COMP.u.uGlobalAlpha, globalAlpha);
      glCtx.uniform2fv(this.COMP.u.uEdgeCenter, this.centerForOutset(this.S.edgeOutset.x, origin.shockUV));
      glCtx.uniform2fv(this.COMP.u.uFillCenter, this.centerForOutset(this.S.fillOutset.x, origin.shockUV));
      glCtx.uniform1f(this.COMP.u.uEdgeOuterRadius, this.S.edgeRadius.x);
      glCtx.uniform1f(this.COMP.u.uFillOuterRadius, this.S.fillRadius.x);
      glCtx.uniform1fv(this.COMP.u.uEdgeProfile, this.S.edgeProfile.x);
      glCtx.uniform1fv(this.COMP.u.uFillProfile, this.S.fillProfile.x);
      glCtx.uniform1f(this.COMP.u.uEdgeIntensity, Math.max(0, this.S.edge.x));
      glCtx.uniform1f(this.COMP.u.uFillIntensity, Math.max(0, this.S.fill.x));
      glCtx.drawArrays(glCtx.TRIANGLES, 0, 3);

      this.rafId = requestAnimationFrame((ms) => this.renderFrame(ms));
    },
  };

  if (loadedAssets) obj.uploadAssets(loadedAssets);
  return obj;
}

function ensureEngine() {
  if (!engine) engine = createEngine();
  return engine;
}

export function startAiGlow(_originEl) {
  if (reducedMotion()) return;
  const eng = ensureEngine();
  if (!eng) return;

  const runToken = {};
  activeRun = runToken;
  eng.dismissing = false;
  eng.pendingFinish = false;
  eng.startedAtMs = performance.now();
  eng.cv.style.display = 'block';

  const kick = () => {
    if (activeRun !== runToken) return;
    eng.enterState('initial', true);
    eng.enterState('hint');
    if (!eng.rafId) {
      eng.lastMs = performance.now();
      eng.rafId = requestAnimationFrame((ms) => eng.renderFrame(ms));
    }
  };

  if (eng.assetsUploaded) {
    kick();
  } else {
    preloadAiGlow().then((assets) => {
      if (assets && activeRun === runToken) {
        if (!eng.assetsUploaded) eng.uploadAssets(assets);
        kick();
      }
    });
  }
}

export function finishAiGlow(ok = true) {
  if (!engine) return;
  if (!ok) {
    engine.pendingFinish = false;
    engine.beginDismiss();
    return;
  }
  if (performance.now() - engine.startedAtMs >= MIN_VISIBLE_MS) {
    engine.beginDismiss();
  } else {
    engine.pendingFinish = true;
  }
}

if (typeof window !== 'undefined') {
  window.__aiGlow = {
    start: startAiGlow,
    finish: finishAiGlow,
    preload: preloadAiGlow,
    setPalette(name) {
      if (PALETTES[name]) paletteName = name;
    },
    setOrigin(mode) {
      if (ORIGINS[mode]) originMode = mode;
    },
    getState() {
      return {
        palette: paletteName,
        origin: originMode,
        state: engine?.state ?? 'idle',
        assetsReady: Boolean(engine?.assetsUploaded || loadedAssets),
        dismissing: Boolean(engine?.dismissing),
        clock: engine?.clock ?? 0,
      };
    },
  };
}
