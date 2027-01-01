/**
 * Rice Paddy — Multi-Style Art Direction Shader Engine & 60fps Performance Governor
 *
 * Implements 3 genuinely distinct, studio-grade, zero-recompile 60fps Art Directions:
 *   0. `sunlit_painterly`  — Gouache 4-band cel shading, FBM sunlit cumulus sky, dual-wave Voronoi caustics, warm golden Fresnel rim
 *   1. `ukiyoe_gold`       — Edo 3-band mineral woodblock shading, washi sky with Kinpaku gold-leaf sun & ink-scroll clouds,
 *                            Prussian-indigo Seigaiha concentric wave water, zero-extra-draw-call Fresnel sumi-ink contours
 *   2. `botanical_diorama` — Kyoto ceramic architectural miniature: 6-step smooth satin wrap, museum-daylight cyclorama with
 *                            cirrus wisps, crystal-clear micro-ripple jade pond, tactile clay/wood micro-grain & cool skylight bounce
 *
 * Plus `createAdaptivePerfController`: zero-allocation 60-frame rolling ring buffer tracking FPS, p50, and p95 frame times
 * with hysteresis DPR scaling to stay locked at 60fps on integrated GPUs.
 */

import * as THREE from "three";

// ---------------------------------------------------------------------------
// 1. ART DIRECTION REGISTRY & METADATA
// ---------------------------------------------------------------------------
export const ART_DIRECTIONS = Object.freeze([
  Object.freeze({
    id: "sunlit_painterly",
    modeIndex: 0,
    name: "Sunlit Painterly",
    shortLabel: "Painterly",
    tagline: "Sunlit gouache clouds, emerald caustics & warm golden rim light",
    swatches: Object.freeze(["#3e89c9", "#3eb49e", "#6da15e", "#ffe296"]),
  }),
  Object.freeze({
    id: "ukiyoe_gold",
    modeIndex: 1,
    name: "Ukiyo-e Ink & Gold",
    shortLabel: "Ukiyo-e",
    tagline: "Antique washi sky, Kinpaku gold sun, Seigaiha waves & sumi-ink contours",
    swatches: Object.freeze(["#eadbc0", "#1b4568", "#d1492e", "#f2c14e"]),
  }),
  Object.freeze({
    id: "botanical_diorama",
    modeIndex: 2,
    name: "Kyoto Ceramic Diorama",
    shortLabel: "Diorama",
    tagline: "Museum-daylight cyclorama, crystal jade water & tactile satin porcelain",
    swatches: Object.freeze(["#9bb4ba", "#5ca89c", "#d8d1c2", "#3e5e57"]),
  }),
]);

const STYLE_INDEX_BY_ID = Object.freeze({
  sunlit_painterly: 0,
  ukiyoe_gold: 1,
  botanical_diorama: 2,
});

// 12-texel 1D DataTexture ramps (12 is divisible by 3, 4, and 6 for crisp step boundaries)
const GRADIENT_RAMPS = Object.freeze({
  sunlit_painterly: {
    data: new Uint8Array([110, 110, 110, 164, 164, 164, 216, 216, 216, 255, 255, 255]),
    filter: THREE.NearestFilter,
  },
  ukiyoe_gold: {
    data: new Uint8Array([92, 92, 92, 92, 178, 178, 178, 178, 255, 255, 255, 255]),
    filter: THREE.NearestFilter,
  },
  botanical_diorama: {
    data: new Uint8Array([96, 120, 142, 162, 180, 196, 210, 222, 232, 241, 249, 255]),
    filter: THREE.LinearFilter,
  },
});

// Sun directions per mood (normalized on read)
const MOOD_SUN_DIRS = Object.freeze({
  morning: [0.48, 0.56, -0.67],
  sunset: [0.76, 0.24, -0.60],
  moonlit: [-0.42, 0.54, -0.73],
  rain: [0.35, 0.62, -0.70],
});

// ---------------------------------------------------------------------------
// 2. CURATED PALETTES (3 ART DIRECTIONS x 4 TIME MOODS)
// ---------------------------------------------------------------------------
const STYLE_MOOD_PALETTES = Object.freeze({
  sunlit_painterly: {
    biomeBlend: 0.26,
    morning: {
      exposure: 1.06,
      skyTop: 0x3b84c6,
      skyMid: 0x8ccbe9,
      skyBot: 0xe2f0e4,
      cloudColor: 0xfffaf0,
      cloudShadow: 0x8fb4d2,
      cloudCoverage: 0.52,
      fog: 0xdcece2,
      fogDensity: 0.0074,
      sunColor: 0xfff2cc,
      sunIntensity: 2.04,
      hemiSky: 0xa6daf4,
      hemiGround: 0x4f6e49,
      hemiIntensity: 1.12,
      fillColor: 0xffecd0,
      fillIntensity: 0.34,
      waterSky: 0x9ed6ef,
      waterShallow: 0x3db59e,
      waterDeep: 0x1b6b7d,
      waterFoam: 0xf7fdf9,
      waterAccent: 0xbff7e0,
      rimColor: 0xffe08a,
      rimStrength: 0.44,
      inkColor: 0x263b36,
      inkStrength: 0.0,
      shadowTint: 0x3c5c78,
      grainStrength: 0.14,
      washiTint: 0xf5efe0,
      goldColor: 0xffe494,
      vermilionColor: 0xe8744a,
      nightFactor: 0.0,
      rainFactor: 0.0,
      valleyInner: 0x88bcae,
      valleyOuter: 0xdcece2,
      karstNear: 0xffffff,
      karstMid: 0xeaf6f4,
      karstFar: 0xdcf0f2,
      mistCol: 0xecf7f2,
      mistOp: 0.34,
      winEmissive: 0.42,
      decalOp: 0.14,
      firefly: 0.0,
      hearthGlow: 0.0,
    },
    sunset: {
      exposure: 0.98,
      skyTop: 0x415b8c,
      skyMid: 0xe89b72,
      skyBot: 0xf8d2a2,
      cloudColor: 0xffe4b8,
      cloudShadow: 0x966a82,
      cloudCoverage: 0.56,
      fog: 0xebc6a2,
      fogDensity: 0.0088,
      sunColor: 0xffbb66,
      sunIntensity: 1.92,
      hemiSky: 0xf7d6b4,
      hemiGround: 0x5c4738,
      hemiIntensity: 0.96,
      fillColor: 0xffcaa0,
      fillIntensity: 0.30,
      waterSky: 0xf0be94,
      waterShallow: 0x4fa394,
      waterDeep: 0x2d546e,
      waterFoam: 0xfff3de,
      waterAccent: 0xffd58a,
      rimColor: 0xffc66e,
      rimStrength: 0.56,
      inkColor: 0x362426,
      inkStrength: 0.0,
      shadowTint: 0x563f64,
      grainStrength: 0.15,
      washiTint: 0xf4dec4,
      goldColor: 0xffcf70,
      vermilionColor: 0xe25a34,
      nightFactor: 0.14,
      rainFactor: 0.0,
      valleyInner: 0xb89c88,
      valleyOuter: 0xebc6a2,
      karstNear: 0xf4d8c0,
      karstMid: 0xf2cab2,
      karstFar: 0xf5c8b0,
      mistCol: 0xfae0c2,
      mistOp: 0.38,
      winEmissive: 1.18,
      decalOp: 0.52,
      firefly: 0.52,
      hearthGlow: 1.05,
    },
    moonlit: {
      exposure: 0.96,
      skyTop: 0x182e4c,
      skyMid: 0x2b4d70,
      skyBot: 0x3e6685,
      cloudColor: 0x9ec0dc,
      cloudShadow: 0x243f5c,
      cloudCoverage: 0.44,
      fog: 0x34556e,
      fogDensity: 0.0098,
      sunColor: 0xc2e2fc,
      sunIntensity: 1.02,
      hemiSky: 0x78a4c8,
      hemiGround: 0x243632,
      hemiIntensity: 0.72,
      fillColor: 0x7ca4cc,
      fillIntensity: 0.28,
      waterSky: 0x5684a8,
      waterShallow: 0x306a80,
      waterDeep: 0x1a3852,
      waterFoam: 0xc8e4f5,
      waterAccent: 0x92d2f0,
      rimColor: 0xb0d8ff,
      rimStrength: 0.44,
      inkColor: 0x122234,
      inkStrength: 0.0,
      shadowTint: 0x203858,
      grainStrength: 0.12,
      washiTint: 0x324b64,
      goldColor: 0xdcf0ff,
      vermilionColor: 0x789cc4,
      nightFactor: 1.0,
      rainFactor: 0.0,
      valleyInner: 0x2c4a62,
      valleyOuter: 0x34556e,
      karstNear: 0x6c8ca2,
      karstMid: 0x5c7e96,
      karstFar: 0x50728a,
      mistCol: 0x7098b2,
      mistOp: 0.30,
      winEmissive: 1.68,
      decalOp: 0.88,
      firefly: 0.92,
      hearthGlow: 2.35,
    },
    rain: {
      exposure: 0.96,
      skyTop: 0x4a6170,
      skyMid: 0x7e969e,
      skyBot: 0xa0b4b6,
      cloudColor: 0xc8d8da,
      cloudShadow: 0x586d78,
      cloudCoverage: 0.78,
      fog: 0x9eb2b4,
      fogDensity: 0.0124,
      sunColor: 0xd0e2e8,
      sunIntensity: 1.08,
      hemiSky: 0xb0c8cc,
      hemiGround: 0x46584f,
      hemiIntensity: 0.92,
      fillColor: 0xb4cad0,
      fillIntensity: 0.26,
      waterSky: 0x9ab4ba,
      waterShallow: 0x4d8286,
      waterDeep: 0x2d535e,
      waterFoam: 0xe2f0f2,
      waterAccent: 0xa6ccd0,
      rimColor: 0xc8e4ec,
      rimStrength: 0.24,
      inkColor: 0x2a3a40,
      inkStrength: 0.0,
      shadowTint: 0x425866,
      grainStrength: 0.14,
      washiTint: 0xa8b8ba,
      goldColor: 0xd8e4e6,
      vermilionColor: 0x7e9298,
      nightFactor: 0.0,
      rainFactor: 1.0,
      valleyInner: 0x788e92,
      valleyOuter: 0x9eb2b4,
      karstNear: 0xbecece,
      karstMid: 0xb4c6c8,
      karstFar: 0xb0c2c6,
      mistCol: 0xc0d2d4,
      mistOp: 0.44,
      winEmissive: 1.20,
      decalOp: 0.50,
      firefly: 0.0,
      hearthGlow: 1.25,
    },
  },

  ukiyoe_gold: {
    biomeBlend: 0.14,
    morning: {
      exposure: 1.00,
      skyTop: 0xc9ae7c,
      skyMid: 0xe7d6b5,
      skyBot: 0xf2e4c7,
      cloudColor: 0xf6ebd2,
      cloudShadow: 0x5c758a,
      cloudCoverage: 0.46,
      fog: 0xebdcb8,
      fogDensity: 0.0078,
      sunColor: 0xffe8ad,
      sunIntensity: 1.96,
      hemiSky: 0xf0e0be,
      hemiGround: 0x544b3c,
      hemiIntensity: 1.00,
      fillColor: 0xe8d0a0,
      fillIntensity: 0.24,
      waterSky: 0xe4d2ae,
      waterShallow: 0x2c6482,
      waterDeep: 0x13304f,
      waterFoam: 0xf8f0dc,
      waterAccent: 0xf2c24e,
      rimColor: 0xf7ca52,
      rimStrength: 0.48,
      inkColor: 0x15181d,
      inkStrength: 0.72,
      shadowTint: 0x243b52,
      grainStrength: 0.22,
      washiTint: 0xf0e0be,
      goldColor: 0xf4c44e,
      vermilionColor: 0xd4462c,
      nightFactor: 0.0,
      rainFactor: 0.0,
      valleyInner: 0xc8b896,
      valleyOuter: 0xebdcb8,
      karstNear: 0xf0e4ca,
      karstMid: 0xe8d9bc,
      karstFar: 0xe2d2b4,
      mistCol: 0xf4e6c8,
      mistOp: 0.34,
      winEmissive: 0.50,
      decalOp: 0.16,
      firefly: 0.0,
      hearthGlow: 0.0,
    },
    sunset: {
      exposure: 0.96,
      skyTop: 0x6f2828,
      skyMid: 0xd1673c,
      skyBot: 0xf0be6c,
      cloudColor: 0xf6cf7a,
      cloudShadow: 0x5c2b34,
      cloudCoverage: 0.50,
      fog: 0xe4b06c,
      fogDensity: 0.0088,
      sunColor: 0xffc668,
      sunIntensity: 1.88,
      hemiSky: 0xf2c896,
      hemiGround: 0x4c342a,
      hemiIntensity: 0.90,
      fillColor: 0xf0a664,
      fillIntensity: 0.24,
      waterSky: 0xe8b472,
      waterShallow: 0x2a5470,
      waterDeep: 0x152742,
      waterFoam: 0xfae8c4,
      waterAccent: 0xffcf56,
      rimColor: 0xffcf5a,
      rimStrength: 0.62,
      inkColor: 0x181214,
      inkStrength: 0.76,
      shadowTint: 0x3b2434,
      grainStrength: 0.24,
      washiTint: 0xeec488,
      goldColor: 0xffcc4d,
      vermilionColor: 0xc93022,
      nightFactor: 0.16,
      rainFactor: 0.0,
      valleyInner: 0xb8865c,
      valleyOuter: 0xe4b06c,
      karstNear: 0xebc498,
      karstMid: 0xe4b486,
      karstFar: 0xdfa678,
      mistCol: 0xf2cb8e,
      mistOp: 0.36,
      winEmissive: 1.24,
      decalOp: 0.54,
      firefly: 0.56,
      hearthGlow: 1.15,
    },
    moonlit: {
      exposure: 0.88,
      skyTop: 0x101c2e,
      skyMid: 0x20354e,
      skyBot: 0x344c60,
      cloudColor: 0x8ea0ae,
      cloudShadow: 0x182638,
      cloudCoverage: 0.38,
      fog: 0x2a4052,
      fogDensity: 0.0110,
      sunColor: 0xd4e2ee,
      sunIntensity: 0.90,
      hemiSky: 0x708ca4,
      hemiGround: 0x1d2428,
      hemiIntensity: 0.62,
      fillColor: 0x6c86a0,
      fillIntensity: 0.20,
      waterSky: 0x486680,
      waterShallow: 0x1d405c,
      waterDeep: 0x0d1f36,
      waterFoam: 0xe2e8e4,
      waterAccent: 0xe6d6a8,
      rimColor: 0xdce4ec,
      rimStrength: 0.44,
      inkColor: 0x0a0e14,
      inkStrength: 0.68,
      shadowTint: 0x142032,
      grainStrength: 0.20,
      washiTint: 0x2e4050,
      goldColor: 0xf4ecd6,
      vermilionColor: 0x7c8ea0,
      nightFactor: 1.0,
      rainFactor: 0.0,
      valleyInner: 0x203242,
      valleyOuter: 0x2a4052,
      karstNear: 0x5c7282,
      karstMid: 0x4e6474,
      karstFar: 0x445a6a,
      mistCol: 0x667e90,
      mistOp: 0.24,
      winEmissive: 1.72,
      decalOp: 0.88,
      firefly: 0.94,
      hearthGlow: 2.30,
    },
    rain: {
      exposure: 0.92,
      skyTop: 0x424a52,
      skyMid: 0x788082,
      skyBot: 0xa8aa9f,
      cloudColor: 0xc2c4ba,
      cloudShadow: 0x4a5258,
      cloudCoverage: 0.76,
      fog: 0xa4a69c,
      fogDensity: 0.0124,
      sunColor: 0xd6d8ce,
      sunIntensity: 1.02,
      hemiSky: 0xb0b4ac,
      hemiGround: 0x444842,
      hemiIntensity: 0.86,
      fillColor: 0x9ea49e,
      fillIntensity: 0.22,
      waterSky: 0x949c9a,
      waterShallow: 0x385868,
      waterDeep: 0x1f3644,
      waterFoam: 0xe6e6dc,
      waterAccent: 0xcfc49a,
      rimColor: 0xdad8cc,
      rimStrength: 0.28,
      inkColor: 0x141618,
      inkStrength: 0.78,
      shadowTint: 0x343c44,
      grainStrength: 0.24,
      washiTint: 0xb2b2a4,
      goldColor: 0xd8d0b6,
      vermilionColor: 0x867066,
      nightFactor: 0.0,
      rainFactor: 1.0,
      valleyInner: 0x7c827e,
      valleyOuter: 0xa4a69c,
      karstNear: 0xb8bcb6,
      karstMid: 0xb0b4b0,
      karstFar: 0xacb0ac,
      mistCol: 0xbec0b8,
      mistOp: 0.42,
      winEmissive: 1.24,
      decalOp: 0.52,
      firefly: 0.0,
      hearthGlow: 1.20,
    },
  },

  botanical_diorama: {
    biomeBlend: 0.24,
    morning: {
      exposure: 1.04,
      skyTop: 0x8ca8b0,
      skyMid: 0xd5e2df,
      skyBot: 0xebede8,
      cloudColor: 0xfbfcf9,
      cloudShadow: 0xbcccd0,
      cloudCoverage: 0.34,
      fog: 0xe6eae5,
      fogDensity: 0.0068,
      sunColor: 0xfff4df,
      sunIntensity: 1.84,
      hemiSky: 0xdeeaee,
      hemiGround: 0x6b675c,
      hemiIntensity: 1.18,
      fillColor: 0xc8e0ec,
      fillIntensity: 0.44,
      waterSky: 0xdbe8e6,
      waterShallow: 0x5ca89c,
      waterDeep: 0x265d65,
      waterFoam: 0xf6faf8,
      waterAccent: 0xdaf4ee,
      rimColor: 0xdaf0f6,
      rimStrength: 0.32,
      inkColor: 0x3b4442,
      inkStrength: 0.0,
      shadowTint: 0x5a6e76,
      grainStrength: 0.18,
      washiTint: 0xebece6,
      goldColor: 0xfff6e2,
      vermilionColor: 0xd9a88c,
      nightFactor: 0.0,
      rainFactor: 0.0,
      valleyInner: 0xb2c8c2,
      valleyOuter: 0xe6eae5,
      karstNear: 0xffffff,
      karstMid: 0xf5f8f6,
      karstFar: 0xedf2f0,
      mistCol: 0xf0f4f1,
      mistOp: 0.28,
      winEmissive: 0.46,
      decalOp: 0.14,
      firefly: 0.0,
      hearthGlow: 0.0,
    },
    sunset: {
      exposure: 0.98,
      skyTop: 0x7b8996,
      skyMid: 0xdec4ac,
      skyBot: 0xf0dfcd,
      cloudColor: 0xfff2e4,
      cloudShadow: 0xb09896,
      cloudCoverage: 0.38,
      fog: 0xebdac8,
      fogDensity: 0.0080,
      sunColor: 0xffcf94,
      sunIntensity: 1.76,
      hemiSky: 0xf4e0cc,
      hemiGround: 0x6a5c50,
      hemiIntensity: 1.02,
      fillColor: 0xd6d2dc,
      fillIntensity: 0.36,
      waterSky: 0xebd6c2,
      waterShallow: 0x62a096,
      waterDeep: 0x345d68,
      waterFoam: 0xfbf4ec,
      waterAccent: 0xffe4c4,
      rimColor: 0xffe4c2,
      rimStrength: 0.38,
      inkColor: 0x463e38,
      inkStrength: 0.0,
      shadowTint: 0x6c5e68,
      grainStrength: 0.18,
      washiTint: 0xf0e0d0,
      goldColor: 0xffe4bc,
      vermilionColor: 0xdc9274,
      nightFactor: 0.12,
      rainFactor: 0.0,
      valleyInner: 0xc2b09e,
      valleyOuter: 0xebdac8,
      karstNear: 0xf2e2d4,
      karstMid: 0xf0dac8,
      karstFar: 0xf0d6c4,
      mistCol: 0xf6e6d6,
      mistOp: 0.32,
      winEmissive: 1.15,
      decalOp: 0.50,
      firefly: 0.48,
      hearthGlow: 1.0,
    },
    moonlit: {
      exposure: 0.90,
      skyTop: 0x1a2838,
      skyMid: 0x2b3f52,
      skyBot: 0x3c5264,
      cloudColor: 0x98b0c4,
      cloudShadow: 0x243446,
      cloudCoverage: 0.28,
      fog: 0x304558,
      fogDensity: 0.0102,
      sunColor: 0xc4dcf4,
      sunIntensity: 0.92,
      hemiSky: 0x7696b4,
      hemiGround: 0x2a3432,
      hemiIntensity: 0.70,
      fillColor: 0x7e9eb8,
      fillIntensity: 0.30,
      waterSky: 0x567892,
      waterShallow: 0x34626e,
      waterDeep: 0x1c3846,
      waterFoam: 0xcce0ec,
      waterAccent: 0xa2cae0,
      rimColor: 0xb0d0ec,
      rimStrength: 0.34,
      inkColor: 0x16202a,
      inkStrength: 0.0,
      shadowTint: 0x243648,
      grainStrength: 0.16,
      washiTint: 0x36485a,
      goldColor: 0xe2eef8,
      vermilionColor: 0x7692aa,
      nightFactor: 1.0,
      rainFactor: 0.0,
      valleyInner: 0x283c4c,
      valleyOuter: 0x304558,
      karstNear: 0x627a8a,
      karstMid: 0x566e80,
      karstFar: 0x4c6476,
      mistCol: 0x6a869a,
      mistOp: 0.22,
      winEmissive: 1.62,
      decalOp: 0.84,
      firefly: 0.86,
      hearthGlow: 2.20,
    },
    rain: {
      exposure: 0.96,
      skyTop: 0x647278,
      skyMid: 0x98a6a8,
      skyBot: 0xb8c4c2,
      cloudColor: 0xd8e0e0,
      cloudShadow: 0x6e7e84,
      cloudCoverage: 0.72,
      fog: 0xb4c0be,
      fogDensity: 0.0114,
      sunColor: 0xdce4e6,
      sunIntensity: 1.08,
      hemiSky: 0xc0cccc,
      hemiGround: 0x545e58,
      hemiIntensity: 0.96,
      fillColor: 0xb8c8cc,
      fillIntensity: 0.34,
      waterSky: 0xaab8b8,
      waterShallow: 0x588886,
      waterDeep: 0x32585e,
      waterFoam: 0xe8f0ee,
      waterAccent: 0xc4d8d6,
      rimColor: 0xd4e2e4,
      rimStrength: 0.22,
      inkColor: 0x364042,
      inkStrength: 0.0,
      shadowTint: 0x526066,
      grainStrength: 0.18,
      washiTint: 0xbec8c6,
      goldColor: 0xe2e8e6,
      vermilionColor: 0x8c9a9c,
      nightFactor: 0.0,
      rainFactor: 1.0,
      valleyInner: 0x8c9c9a,
      valleyOuter: 0xb4c0be,
      karstNear: 0xc8d2d0,
      karstMid: 0xc0cac8,
      karstFar: 0xbcc6c6,
      mistCol: 0xced6d4,
      mistOp: 0.38,
      winEmissive: 1.18,
      decalOp: 0.48,
      firefly: 0.0,
      hearthGlow: 1.15,
    },
  },
});

// ---------------------------------------------------------------------------
// 3. SHARED GLSL NOISE & SHADING SNIPPETS (Lean 2-3 octave ALU, r170 safe)
// ---------------------------------------------------------------------------
const GLSL_NOISE_HELPERS = /* glsl */ `
float paddyHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float paddyNoise21(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = paddyHash21(i);
  float b = paddyHash21(i + vec2(1.0, 0.0));
  float c = paddyHash21(i + vec2(0.0, 1.0));
  float d = paddyHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float paddyFbm3(vec2 p) {
  float v = 0.0;
  float a = 0.52;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  v += a * paddyNoise21(p); p = rot * p * 2.04 + vec2(13.7, 7.1); a *= 0.5;
  v += a * paddyNoise21(p); p = rot * p * 2.02 + vec2(5.3, 19.4); a *= 0.5;
  v += a * paddyNoise21(p);
  return v;
}
`;

// ---------------------------------------------------------------------------
// 4. PROCEDURAL SKY DOME SHADERS (1 draw call across all 3 styles & 4 moods)
// ---------------------------------------------------------------------------
const SKY_VERTEX_SHADER = /* glsl */ `
varying vec3 vPaddySkyWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vPaddySkyWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
uniform float uStyleMode;
uniform float uTime;
uniform vec3 uTopColor;
uniform vec3 uMidColor;
uniform vec3 uBotColor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uCloudColor;
uniform vec3 uCloudShadowColor;
uniform float uCloudCoverage;
uniform float uNightFactor;
uniform float uRainFactor;
uniform vec3 uWashiTint;
uniform vec3 uGoldColor;
uniform vec3 uVermilionColor;

varying vec3 vPaddySkyWorldPos;

${GLSL_NOISE_HELPERS}

void main() {
  vec3 dir = normalize(vPaddySkyWorldPos);
  vec3 sunD = normalize(uSunDir);
  float h = clamp(dir.y, 0.0, 1.0);
  float sunDot = max(dot(dir, sunD), 0.0001);
  float horizonBand = exp(-abs(dir.y) * 7.2);

  // Base vertical atmospheric gradient
  vec3 col = mix(uBotColor, uMidColor, smoothstep(0.0, 0.28, h));
  col = mix(col, uTopColor, smoothstep(0.22, 0.86, h));

  // Project upper hemisphere to a gentle curved cloud plane (zero pole pinching)
  vec2 skyUV = dir.xz / (max(dir.y, 0.075) + 0.16);

  if (uStyleMode < 0.5) {
    // --- STYLE 0: SUNLIT PAINTERLY ---
    // Rayleigh-feel warm horizon scatter + lush drifting FBM sunlit cumulus bands
    col = mix(col, uBotColor * 1.06, horizonBand * 0.58);
    col += uSunColor * pow(sunDot, 5.0) * (0.18 + horizonBand * 0.24) * (1.0 - uRainFactor * 0.65);

    vec2 drift = vec2(uTime * 0.016, uTime * 0.007);
    float cBase = paddyFbm3(skyUV * 0.85 + drift);
    float cDetail = paddyNoise21(skyUV * 2.35 - drift * 1.35 + vec2(cBase * 0.85));
    float cloudField = cBase * 0.72 + cDetail * 0.28;
    float thresh = mix(0.60, 0.34, clamp(uCloudCoverage, 0.0, 1.0));
    float cloudMask = smoothstep(thresh, thresh + 0.18, cloudField) * smoothstep(0.03, 0.22, h);

    // Painterly sunlit top vs cool belly shading on cumulus puffs
    float puffLight = paddyFbm3(skyUV * 0.85 + drift + sunD.xz * 0.22);
    float sunlitEdge = clamp((cloudField - puffLight) * 2.6 + 0.55 + sunDot * 0.35, 0.0, 1.0);
    // Soft 3-step gouache quantization inside clouds
    float paintedShade = mix(sunlitEdge, floor(sunlitEdge * 3.0 + 0.5) / 3.0, 0.42);
    vec3 cloudCol = mix(uCloudShadowColor, uCloudColor, paintedShade);
    cloudCol += uSunColor * pow(sunDot, 8.0) * 0.26 * (1.0 - uRainFactor * 0.7);
    col = mix(col, cloudCol, cloudMask * mix(0.82, 0.92, uRainFactor));

    // Soft warm sun halo + gentle glowing core
    float halo = pow(sunDot, 14.0) * 0.32 + smoothstep(0.9945, 0.9992, sunDot) * 0.65;
    col += uSunColor * halo * (1.0 - uRainFactor * 0.85);
  } else if (uStyleMode < 1.5) {
    // --- STYLE 1: UKIYO-E INK & GOLD ---
    // Antique washi-paper fiber grain + crisp Kinpaku gold-leaf sun disc + horizontal ink-scroll kasumi ribbons
    float fiberA = paddyNoise21(vec2(dir.x * 42.0 + dir.z * 18.0, dir.y * 140.0));
    float fiberB = paddyNoise21(vec2(dir.z * 64.0, dir.y * 22.0));
    float washiGrain = (fiberA * 0.65 + fiberB * 0.35 - 0.5) * 0.065;
    col = mix(col, col * (0.97 + washiGrain) + uWashiTint * washiGrain * 0.35, 1.0);
    col = mix(col, uBotColor, horizonBand * 0.45);

    // Stylized horizontal Japanese kasumi (ink-scroll cloud ribbons)
    float az = atan(dir.z, dir.x);
    float bandWave = sin(az * 3.0 + uTime * 0.04) * 0.024 + sin(az * 7.0 - uTime * 0.025) * 0.011;
    float yBand = h + bandWave;
    float ribbon1 = smoothstep(0.11, 0.125, yBand) * (1.0 - smoothstep(0.175, 0.190, yBand));
    float ribbon2 = smoothstep(0.24, 0.255, yBand + sin(az * 4.0 + 1.2) * 0.018)
                  * (1.0 - smoothstep(0.295, 0.312, yBand + sin(az * 4.0 + 1.2) * 0.018));
    float ribbonBreak = smoothstep(0.32, 0.52, paddyNoise21(vec2(az * 2.4 + uTime * 0.018, floor(yBand * 12.0))));
    float kasumiMask = clamp((ribbon1 + ribbon2 * 0.85) * ribbonBreak * mix(0.85, 1.15, uCloudCoverage), 0.0, 1.0);

    // Crisp woodblock gold-and-ink edging on scroll clouds
    float ribbonEdge = smoothstep(0.10, 0.35, kasumiMask) * (1.0 - smoothstep(0.55, 0.88, kasumiMask));
    vec3 kasumiFill = mix(uCloudColor, uCloudShadowColor, smoothstep(0.12, 0.30, h) * 0.45);
    col = mix(col, kasumiFill, smoothstep(0.35, 0.72, kasumiMask) * 0.78);
    col = mix(col, uGoldColor, ribbonEdge * (1.0 - uNightFactor * 0.6) * 0.55);

    // Kinpaku gold-leaf sun/moon disc with crisp vermilion corona
    float discMask = smoothstep(0.9922, 0.9938, sunDot);
    float coronaRing = smoothstep(0.978, 0.9920, sunDot) * (1.0 - discMask);
    float goldFoil = 0.88 + 0.22 * paddyNoise21(vec2(az * 28.0, h * 28.0));
    float discVis = 1.0 - uRainFactor * 0.82;
    col = mix(col, uVermilionColor * 1.12, coronaRing * 0.62 * discVis * (1.0 - uNightFactor * 0.7));
    col = mix(col, uGoldColor * (1.28 * goldFoil), discMask * discVis);
    col += uGoldColor * pow(sunDot, 10.0) * 0.20 * discVis;
  } else {
    // --- STYLE 2: KYOTO CERAMIC DIORAMA ---
    // Clean gallery-daylight cyclorama with soft horizon studio haze & delicate high-altitude cirrus wisps
    col = mix(col, uBotColor, exp(-abs(dir.y) * 5.4) * 0.72);
    vec2 cirrusUV = vec2(skyUV.x * 0.45 + uTime * 0.010, skyUV.y * 1.85 - uTime * 0.004);
    float c1 = paddyNoise21(cirrusUV * 1.6);
    float c2 = paddyNoise21(cirrusUV * 3.4 + vec2(c1 * 1.1, 0.4));
    float wisp = smoothstep(0.58, 0.84, c1 * 0.55 + c2 * 0.45) * smoothstep(0.08, 0.34, h);
    col = mix(col, uCloudColor, wisp * mix(0.32, 0.62, uRainFactor));

    // Soft museum key-light bloom (no hard cartoon sun disc)
    float softKey = pow(sunDot, 9.0) * 0.24 + pow(sunDot, 48.0) * 0.28;
    col += uSunColor * softKey * (1.0 - uRainFactor * 0.75);
  }

  // Subtle starfield in moonlit mode across all styles
  if (uNightFactor > 0.05 && uRainFactor < 0.5) {
    vec2 starCell = floor(skyUV * 26.0);
    float starRnd = paddyHash21(starCell);
    vec2 starFrac = fract(skyUV * 26.0) - 0.5;
    float starDot = smoothstep(0.14, 0.02, length(starFrac)) * step(0.986, starRnd);
    float twinkle = 0.65 + 0.35 * sin(uTime * 2.4 + starRnd * 40.0);
    col += vec3(0.92, 0.96, 1.0) * starDot * twinkle * uNightFactor * smoothstep(0.10, 0.40, h) * 0.95;
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------------------------------------------------------------------------
// 5. UNIFIED HIGH-CRAFT WATER SHADERS (Sunlit Caustics / Ukiyo-e Seigaiha / Diorama Pond)
// ---------------------------------------------------------------------------
const WATER_VERTEX_SHADER = /* glsl */ `
attribute float aTier;
attribute float aEdge;
attribute vec2 aFlowDir;

uniform float uTime;
uniform float uStyleMode;

varying vec3 vPaddyWorldPos;
varying float vPaddyTier;
varying float vPaddyEdge;
varying vec2 vPaddyFlowDir;

void main() {
  vPaddyTier = aTier;
  vPaddyEdge = aEdge;
  float fLen = length(aFlowDir);
  vPaddyFlowDir = fLen > 0.001 ? (aFlowDir / fLen) : vec2(0.0, -1.0);

  vec3 pos = position;
  float amp = uStyleMode < 0.5 ? 0.014 : (uStyleMode < 1.5 ? 0.011 : 0.006);
  pos.y += sin(pos.x * 1.35 + uTime * 1.55) * cos(pos.z * 1.25 - uTime * 1.25) * amp;
  vec4 wp = modelMatrix * vec4(pos, 1.0);
  vPaddyWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
uniform float uStyleMode;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uShallowColor;
uniform vec3 uDeepColor;
uniform vec3 uFoamColor;
uniform vec3 uAccentColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uSluicePos[5];

varying vec3 vPaddyWorldPos;
varying float vPaddyTier;
varying float vPaddyEdge;
varying vec2 vPaddyFlowDir;

${GLSL_NOISE_HELPERS}

// Fast dual-layer Voronoi-feel sunlit caustics (lean ALU: 2 rotated interference lattices + cell edge)
float paddyCaustics(vec2 p, float t) {
  vec2 p1 = p * 1.65 + vec2(t * 0.24, -t * 0.19);
  vec2 p2 = mat2(0.76, -0.65, 0.65, 0.76) * p * 2.15 + vec2(-t * 0.21, t * 0.27);
  float n1 = paddyNoise21(p1);
  float n2 = paddyNoise21(p2 + vec2(n1 * 0.85, -n1 * 0.65));
  float ridgeA = 1.0 - abs(sin(p1.x * 2.1 + n2 * 3.1) + cos(p1.y * 2.1 - n1 * 2.8)) * 0.5;
  float ridgeB = 1.0 - abs(sin(p2.x * 2.3 - n1 * 2.6) + cos(p2.y * 2.3 + n2 * 2.9)) * 0.5;
  float c = pow(clamp(ridgeA * 0.55 + ridgeB * 0.45, 0.0001, 1.0), 4.2);
  return smoothstep(0.18, 0.88, c);
}

// Traditional Edo Seigaiha (concentric scalloped wave arcs) — pure arithmetic, zero loops!
float paddySeigaiha(vec2 p) {
  vec2 g = p * 1.05;
  vec2 rowA = fract(g) - vec2(0.5, 0.0);
  vec2 rowB = fract(g + vec2(0.5, 0.5)) - vec2(0.5, 0.0);
  float dA = length(rowA);
  float dB = length(rowB);
  // Pick overlapping front scallop cleanly
  float d = (rowB.y < 0.52 && dB < 0.54) ? dB : dA;
  float rings = abs(sin(d * 18.84955)); // 3 crisp concentric rings per scallop
  float arcLine = smoothstep(0.78, 0.96, rings) * smoothstep(0.56, 0.46, d);
  return arcLine;
}

void main() {
  vec2 p = vPaddyWorldPos.xz;
  float isStream = step(vPaddyTier, 0.5);
  float flowSpeed = mix(0.15, 0.84, isStream);
  vec2 flowP = p + vPaddyFlowDir * (uTime * flowSpeed);
  vec3 viewDir = normalize(cameraPosition - vPaddyWorldPos);
  vec3 sunD = normalize(uSunDir);

  // Sluice ripple foam (shared topology data, styled per art direction)
  float sluiceFoam = 0.0;
  float sluiceRings = 0.0;
  for (int i = 0; i < 5; i++) {
    float d = length(p - uSluicePos[i].xz);
    if (d < 2.2 && abs(vPaddyWorldPos.y - uSluicePos[i].y) < 0.75) {
      float ring = sin(d * 8.5 - uTime * 3.8) * 0.5 + 0.5;
      sluiceFoam += smoothstep(0.58, 0.08, d) * 0.56;
      sluiceRings += ring * smoothstep(2.15, 0.14, d) * 0.34;
    }
  }

  vec3 waterCol;
  float alpha = 0.88;

  if (uStyleMode < 0.5) {
    // --- STYLE 0: SUNLIT PAINTERLY ---
    float w1 = sin(flowP.x * 2.4 + flowP.y * 1.9 + uTime * 1.85);
    float w2 = cos(flowP.x * 3.7 - flowP.y * 3.0 - uTime * 1.45);
    vec3 n = normalize(vec3((w1 + w2 * 0.55) * 0.055, 1.0, (w2 - w1 * 0.45) * 0.055));

    float fresnel = pow(clamp(1.0 - max(dot(n, viewDir), 0.0), 0.0001, 1.0), 2.3);
    float depthT = clamp(0.42 + vPaddyTier * 0.12 - isStream * 0.24, 0.0, 1.0);
    waterCol = mix(uDeepColor, uShallowColor, depthT);

    // Sunlit shimmering caustics dancing on shallow terrace beds
    float caust = paddyCaustics(flowP * 0.85, uTime);
    waterCol += uAccentColor * caust * (0.24 + depthT * 0.22);

    // Crisp Fresnel sky mirror reflection
    waterCol = mix(waterCol, uSkyColor, clamp(fresnel * 0.82 + 0.14, 0.0, 0.90));

    // Painterly sparkling sun glints
    vec3 halfV = normalize(sunD + viewDir + vec3(0.0, 0.0001, 0.0));
    float spec = pow(max(dot(n, halfV), 0.0001), 56.0);
    float sparkle = smoothstep(0.35, 0.85, spec) * 0.72 + spec * 0.45;
    waterCol += uSunColor * sparkle;

    // Rhythmic white sluice & shoreline foam
    float shoreFoam = (1.0 - smoothstep(0.0, 0.34, vPaddyEdge)) * (0.26 + 0.10 * sin(p.x * 3.0 + p.y * 2.5 + uTime * 2.2));
    float foam = clamp(sluiceFoam + sluiceRings + shoreFoam, 0.0, 0.86);
    waterCol = mix(waterCol, uFoamColor, foam);
    alpha = mix(0.84, 0.96, clamp(fresnel + foam * 0.4, 0.0, 1.0));
  } else if (uStyleMode < 1.5) {
    // --- STYLE 1: UKIYO-E INK & GOLD ---
    float w1 = sin(flowP.x * 2.0 + flowP.y * 1.4 + uTime * 1.35);
    float w2 = cos(flowP.x * 2.9 - flowP.y * 2.2 - uTime * 1.10);
    vec3 n = normalize(vec3((w1 + w2 * 0.4) * 0.045, 1.0, (w2 - w1 * 0.4) * 0.045));

    float fresnel = pow(clamp(1.0 - max(dot(n, viewDir), 0.0), 0.0001, 1.0), 2.5);
    // Crisp 3-band Prussian mineral depth shading
    float depthRaw = clamp(0.34 + vPaddyTier * 0.14 - isStream * 0.22 + w1 * 0.06, 0.0, 1.0);
    float depthBand = floor(depthRaw * 3.0) / 2.5;
    waterCol = mix(uDeepColor, uShallowColor, clamp(depthBand, 0.0, 1.0));
    waterCol = mix(waterCol, uSkyColor, smoothstep(0.35, 0.82, fresnel) * 0.42);

    // Seigaiha concentric wave highlights drifting gently with the current
    float seigaiha = paddySeigaiha(flowP * 0.68 + vec2(0.0, sin(flowP.x * 0.6 + uTime * 0.6) * 0.08));
    waterCol = mix(waterCol, uFoamColor, seigaiha * 0.34);

    // Shimmering Kinpaku gold-leaf specular flecks
    vec3 halfV = normalize(sunD + viewDir + vec3(0.0, 0.0001, 0.0));
    float specBase = pow(max(dot(n, halfV), 0.0001), 34.0);
    float goldFleck = step(0.42, paddyNoise21(flowP * 3.6 + vec2(uTime * 0.35, -uTime * 0.25)));
    waterCol += uAccentColor * (smoothstep(0.18, 0.62, specBase) * (0.55 + 0.55 * goldFleck));

    // Crisp ivory woodblock foam outlines along shorelines & sluices
    float edgeOutline = 1.0 - smoothstep(0.02, 0.24, vPaddyEdge);
    float sluiceCrisp = smoothstep(0.24, 0.52, sluiceFoam + sluiceRings * 1.15);
    float foam = clamp(edgeOutline * 0.62 + sluiceCrisp * 0.85, 0.0, 0.92);
    waterCol = mix(waterCol, uFoamColor, foam);
    alpha = mix(0.90, 0.98, clamp(fresnel * 0.5 + foam * 0.4, 0.0, 1.0));
  } else {
    // --- STYLE 2: KYOTO CERAMIC DIORAMA ---
    // Fine micro-ripple normal perturbation + soft Beer-Lambert jade depth absorption + glass Fresnel
    float r1 = sin(flowP.x * 4.2 + flowP.y * 3.6 + uTime * 1.65);
    float r2 = cos(flowP.x * 6.8 - flowP.y * 5.4 - uTime * 1.30);
    float r3 = sin((flowP.x - flowP.y) * 9.5 + uTime * 2.10);
    vec3 n = normalize(vec3((r1 * 0.45 + r2 * 0.35 + r3 * 0.20) * 0.032, 1.0, (r2 * 0.45 - r1 * 0.35 + r3 * 0.20) * 0.032));

    float NdotV = max(dot(n, viewDir), 0.0);
    float fresnel = 0.06 + 0.94 * pow(clamp(1.0 - NdotV, 0.0001, 1.0), 3.6);

    // Beer-Lambert-inspired shallow jade to deep ceramic teal absorption
    float opticalDepth = clamp(0.95 - vPaddyTier * 0.16 + isStream * 0.32 + (1.0 - vPaddyEdge) * -0.25, 0.08, 1.25);
    float transmittance = exp(-opticalDepth * 1.35);
    waterCol = mix(uDeepColor, uShallowColor, clamp(transmittance, 0.0, 1.0));

    // Subtle delicate subsurface ripple sheen
    float microCaust = pow(clamp(0.5 + 0.25 * r1 + 0.25 * r2, 0.0001, 1.0), 3.0) * 0.12;
    waterCol += uAccentColor * microCaust * transmittance;

    // Clean glass-like studio sky reflection
    waterCol = mix(waterCol, uSkyColor, clamp(fresnel * 0.88, 0.0, 0.90));

    // Crisp porcelain specular reflection
    vec3 halfV = normalize(sunD + viewDir + vec3(0.0, 0.0001, 0.0));
    float spec = pow(max(dot(n, halfV), 0.0001), 96.0) * 0.85 + pow(max(dot(n, halfV), 0.0001), 22.0) * 0.12;
    waterCol += uSunColor * spec;

    // Delicate edge meniscus sheen + restrained sluice froth
    float meniscus = (1.0 - smoothstep(0.0, 0.18, vPaddyEdge)) * 0.36;
    float foam = clamp(sluiceFoam * 0.72 + sluiceRings * 0.55 + meniscus, 0.0, 0.78);
    waterCol = mix(waterCol, uFoamColor, foam);
    alpha = mix(0.74, 0.95, clamp(fresnel * 0.85 + foam * 0.45 + (1.0 - transmittance) * 0.25, 0.0, 1.0));
  }

  // Smoothly feather water shoreline edges (eliminates grid-quad stair-stepping on curved terraces)
  // and fade outer river/delta perimeters seamlessly into the misty valley floor.
  float shoreAlpha = mix(0.22, 1.0, smoothstep(0.0, 0.22, vPaddyEdge));
  float outerFade = 1.0 - smoothstep(24.8, 28.8, length(vPaddyWorldPos.xz)) * isStream;
  alpha *= shoreAlpha * outerFade;

  // Exact exponential-squared fog matching scene.fog (FogExp2) in linear space
  float camDist = length(cameraPosition - vPaddyWorldPos);
  float fogF = 1.0 - exp(-uFogDensity * uFogDensity * camDist * camDist);
  waterCol = mix(waterCol, uFogColor, clamp(fogF, 0.0, 1.0));

  gl_FragColor = vec4(waterCol, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------------------------------------------------------------------------
// 6. ONBEFORECOMPILE SHADER PATCHES (r170 MeshToonMaterial SAFE HOOKS)
// ---------------------------------------------------------------------------
const WORLD_DATA_VERTEX_INJECT = /* glsl */ `
#include <worldpos_vertex>
vec4 paddyWp = vec4( transformed, 1.0 );
vec3 paddyWn = objectNormal;
#ifdef USE_BATCHING
  paddyWp = batchingMatrix * paddyWp;
  paddyWn = mat3( batchingMatrix ) * paddyWn;
#endif
#ifdef USE_INSTANCING
  paddyWp = instanceMatrix * paddyWp;
  paddyWn = mat3( instanceMatrix ) * paddyWn;
#endif
paddyWp = modelMatrix * paddyWp;
vPaddyWorldPos = paddyWp.xyz;
vPaddyWorldNormal = normalize( mat3( modelMatrix ) * paddyWn );
`;

const TERRAIN_FRAGMENT_INJECT = /* glsl */ `
{
  vec3 pN = normalize(vPaddyWorldNormal + vec3(0.0, 0.0001, 0.0)) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 pV = normalize(cameraPosition - vPaddyWorldPos + vec3(0.0, 0.0001, 0.0));
  vec3 pSun = normalize(uPaddySunDir);
  float pNdotV = clamp(dot(pN, pV), 0.0, 1.0);
  float pNdotL = dot(pN, pSun);
  float pFres = 1.0 - pNdotV;
  vec2 wpXZ = vPaddyWorldPos.xz;

  if (uStyleMode < 0.5) {
    // Sunlit Painterly: world-space directional gouache brush variation + warm golden ridge rim
    float brush = paddyNoise21(wpXZ * 0.42 + vec2(vPaddyWorldPos.y * 0.65, 0.0)) * 0.65
                + paddyNoise21(wpXZ * 1.35 - vec2(0.0, vPaddyWorldPos.y * 0.9)) * 0.35;
    outgoingLight *= (0.93 + brush * 0.14);
    float shadowMask = smoothstep(0.18, -0.35, pNdotL);
    outgoingLight = mix(outgoingLight, outgoingLight * (vec3(0.76) + uShadowTint * 0.38), shadowMask * 0.42);
    float sunRim = pow(max(pFres, 0.0001), 2.5) * smoothstep(-0.15, 0.72, pNdotL) * smoothstep(0.20, 0.88, pN.y);
    outgoingLight += uRimColor * sunRim * uRimStrength * 0.82;
  } else if (uStyleMode < 1.5) {
    // Ukiyo-e Ink & Gold: washi woodblock texture + sumi-ink terrace contours + gold-leaf ridge sheen
    float paper = paddyNoise21(vec2(wpXZ.x * 2.2, wpXZ.y * 5.6 + vPaddyWorldPos.y * 2.8));
    outgoingLight *= (0.91 + paper * 0.17);
    // Subtle woodblock relief contour bands + Fresnel ridge ink
    float slopeInk = smoothstep(0.54, 0.86, pFres) * smoothstep(0.18, 0.65, 1.0 - pN.y);
    float contourWave = abs(fract(vPaddyWorldPos.y * 1.15) - 0.5);
    float terraceInk = (1.0 - smoothstep(0.0, 0.055, contourWave)) * smoothstep(0.22, 0.65, 1.0 - pN.y) * 0.45;
    float inkMask = clamp((slopeInk * 0.78 + terraceInk) * uInkStrength, 0.0, 0.82);
    outgoingLight = mix(outgoingLight, uInkColor, inkMask);
    float goldRim = pow(max(pFres, 0.0001), 2.8) * smoothstep(0.05, 0.82, pNdotL) * smoothstep(0.35, 0.92, pN.y);
    outgoingLight += uRimColor * goldRim * uRimStrength * 0.68;
  } else {
    // Kyoto Ceramic Diorama: tactile clay micro-grain + satin skylight bounce rim
    float clayGrain = paddyNoise21(wpXZ * 4.8 + vec2(vPaddyWorldPos.y * 3.2)) * 0.6
                    + paddyNoise21(wpXZ * 11.5) * 0.4;
    outgoingLight *= (0.95 + (clayGrain - 0.5) * uGrainStrength * 0.45);
    float skyBounce = pow(max(pFres, 0.0001), 2.8) * (0.35 + 0.65 * max(pN.y, 0.0));
    outgoingLight += uRimColor * skyBounce * uRimStrength * 0.55;
  }
}
#include <opaque_fragment>
`;

const STYLIZED_FRAGMENT_INJECT = /* glsl */ `
{
  vec3 pN = normalize(vPaddyWorldNormal + vec3(0.0, 0.0001, 0.0)) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 pV = normalize(cameraPosition - vPaddyWorldPos + vec3(0.0, 0.0001, 0.0));
  vec3 pSun = normalize(uPaddySunDir);
  float pNdotV = clamp(dot(pN, pV), 0.0, 1.0);
  float pNdotL = dot(pN, pSun);
  float pFres = 1.0 - pNdotV;
  vec2 wpSeed = vPaddyWorldPos.xz + vec2(vPaddyWorldPos.y * 0.73, -vPaddyWorldPos.y * 0.41);

  if (uStyleMode < 0.5) {
    // Sunlit Painterly: subtle brush variation + warm golden sunlight Fresnel rim
    float stroke = paddyNoise21(wpSeed * 1.45);
    outgoingLight *= (0.94 + stroke * 0.12 * uMatGrainScale);
    float shadowMask = smoothstep(0.15, -0.40, pNdotL);
    outgoingLight = mix(outgoingLight, outgoingLight * (vec3(0.78) + uShadowTint * 0.34), shadowMask * 0.36);
    float sunRim = pow(max(pFres, 0.0001), 2.2) * smoothstep(-0.22, 0.68, pNdotL);
    outgoingLight += uRimColor * sunRim * uRimStrength * uMatRimScale;
  } else if (uStyleMode < 1.5) {
    // Ukiyo-e Ink & Gold: crisp zero-extra-draw-call Fresnel sumi-ink contours + gold-leaf sunlit rim
    float washi = paddyNoise21(wpSeed * 3.2);
    outgoingLight *= (0.92 + washi * 0.15 * uMatGrainScale);
    float inkEdge = smoothstep(0.56, 0.80, pFres) * clamp(uInkStrength * uMatInkScale, 0.0, 1.0);
    // Keep upward-facing flat tops clean while inking silhouettes crisply
    float flatSuppress = 1.0 - smoothstep(0.92, 0.99, abs(pN.y)) * 0.55;
    outgoingLight = mix(outgoingLight, uInkColor, inkEdge * flatSuppress * 0.88);
    float goldRim = pow(max(pFres, 0.0001), 2.6) * smoothstep(0.08, 0.80, pNdotL) * (1.0 - inkEdge * 0.65);
    outgoingLight += uRimColor * goldRim * uRimStrength * uMatRimScale * 0.88;
  } else {
    // Kyoto Ceramic Diorama: tactile clay/wood micro-grain + soft satin skylight bounce rim
    float micro = paddyNoise21(wpSeed * 7.4);
    outgoingLight *= (0.96 + (micro - 0.5) * uGrainStrength * 0.42 * uMatGrainScale);
    float skyRim = pow(max(pFres, 0.0001), 3.0) * (0.35 + 0.65 * clamp(pN.y * 0.5 + 0.5, 0.0, 1.0));
    float keySheen = pow(max(dot(pN, normalize(pSun + pV + vec3(0.0, 0.0001, 0.0))), 0.0001), 16.0) * 0.12;
    outgoingLight += uRimColor * skyRim * uRimStrength * uMatRimScale * 0.68 + uRimColor * keySheen;
  }
}
#include <opaque_fragment>
`;

const RICE_FRAGMENT_INJECT = /* glsl */ `
{
  vec3 pN = normalize(vPaddyWorldNormal + vec3(0.0, 0.0001, 0.0)) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 pV = normalize(cameraPosition - vPaddyWorldPos + vec3(0.0, 0.0001, 0.0));
  vec3 pSun = normalize(uPaddySunDir);
  float tip = clamp(vPaddyBladeY, 0.0, 1.0);
  float backLit = pow(clamp(dot(-pV, pSun) * 0.5 + 0.5, 0.0001, 1.0), 2.2);

  if (uStyleMode < 0.5) {
    // Sunlit Painterly: lush backlit sun translucency + golden-emerald tip sheen
    outgoingLight += uRimColor * (tip * tip) * (0.22 + backLit * 0.34) * uRimStrength;
  } else if (uStyleMode < 1.5) {
    // Ukiyo-e Ink & Gold: delicate sumi-ink blade tip contour + warm gold-leaf sun highlight
    float tipInk = smoothstep(0.76, 0.98, tip) * 0.32 * uInkStrength;
    outgoingLight = mix(outgoingLight, uInkColor, tipInk);
    outgoingLight += uRimColor * smoothstep(0.35, 0.85, tip) * backLit * 0.36 * uRimStrength;
  } else {
    // Kyoto Ceramic Diorama: satin botanical dew-tip highlight + crisp sky bounce
    float dew = smoothstep(0.62, 1.0, tip);
    outgoingLight += uRimColor * dew * (0.18 + backLit * 0.16) * uRimStrength;
  }
}
#include <opaque_fragment>
`;

// ---------------------------------------------------------------------------
// 7. HELPERS
// ---------------------------------------------------------------------------
function resolveStyleId(styleId) {
  return Object.prototype.hasOwnProperty.call(STYLE_INDEX_BY_ID, styleId)
    ? styleId
    : "sunlit_painterly";
}

function resolveMoodKey(moodKey) {
  return moodKey === "sunset" || moodKey === "moonlit" || moodKey === "rain"
    ? moodKey
    : "morning";
}

// ---------------------------------------------------------------------------
// 8. ART DIRECTION ENGINE FACTORY
// ---------------------------------------------------------------------------
export function createArtDirectionEngine({
  renderer = null,
  scene = null,
  sunLight = null,
  hemiLight = null,
  fillLight = null,
} = {}) {
  let activeStyleId = "sunlit_painterly";
  let lastMoodKey = "morning";
  let lastBiomeRef = null;

  // Single shared 12-texel 1D gradient DataTexture (updates O(1) across all meshes, ZERO shader recompile!)
  const gradientBuffer = new Uint8Array(GRADIENT_RAMPS.sunlit_painterly.data);
  const sharedGradientTex = new THREE.DataTexture(gradientBuffer, 12, 1, THREE.RedFormat);
  sharedGradientTex.minFilter = GRADIENT_RAMPS.sunlit_painterly.filter;
  sharedGradientTex.magFilter = GRADIENT_RAMPS.sunlit_painterly.filter;
  sharedGradientTex.generateMipmaps = false;
  sharedGradientTex.needsUpdate = true;

  // Shared surface uniforms — mutating .value updates ALL terrain, stylized, and rice materials instantaneously!
  const sharedUniforms = {
    uStyleMode: { value: 0.0 },
    uArtTime: { value: 0.0 },
    uPaddySunDir: { value: new THREE.Vector3(...MOOD_SUN_DIRS.morning).normalize() },
    uRimColor: { value: new THREE.Color(0xffe08a) },
    uRimStrength: { value: 0.44 },
    uInkColor: { value: new THREE.Color(0x263b36) },
    uInkStrength: { value: 0.0 },
    uShadowTint: { value: new THREE.Color(0x3c5c78) },
    uGrainStrength: { value: 0.14 },
  };

  // Pre-allocated target scratch objects (ZERO per-frame allocations in update()!)
  const target = {
    exposure: 1.06,
    skyTop: new THREE.Color(),
    skyMid: new THREE.Color(),
    skyBot: new THREE.Color(),
    cloudColor: new THREE.Color(),
    cloudShadow: new THREE.Color(),
    cloudCoverage: 0.52,
    fog: new THREE.Color(),
    fogDensity: 0.0074,
    sunDir: new THREE.Vector3(),
    sunColor: new THREE.Color(),
    sunIntensity: 2.04,
    hemiSky: new THREE.Color(),
    hemiGround: new THREE.Color(),
    hemiIntensity: 1.12,
    fillColor: new THREE.Color(),
    fillIntensity: 0.34,
    waterSky: new THREE.Color(),
    waterShallow: new THREE.Color(),
    waterDeep: new THREE.Color(),
    waterFoam: new THREE.Color(),
    waterAccent: new THREE.Color(),
    rimColor: new THREE.Color(),
    rimStrength: 0.44,
    inkColor: new THREE.Color(),
    inkStrength: 0.0,
    shadowTint: new THREE.Color(),
    grainStrength: 0.14,
    washiTint: new THREE.Color(),
    goldColor: new THREE.Color(),
    vermilionColor: new THREE.Color(),
    nightFactor: 0.0,
    rainFactor: 0.0,
    // Auxiliary atmosphere colors exposed for callers syncing valley/karst/mist
    valleyInner: new THREE.Color(),
    valleyOuter: new THREE.Color(),
    karstNear: new THREE.Color(),
    karstMid: new THREE.Color(),
    karstFar: new THREE.Color(),
    mistCol: new THREE.Color(),
    mistOp: 0.34,
    winEmissive: 0.42,
    decalOp: 0.14,
    firefly: 0.0,
    hearthGlow: 0.0,
  };
  const _biomeTmpColor = new THREE.Color();
  const _sunPosTmp = new THREE.Vector3();

  // Tracked objects created by this engine for live uniform updates & clean dispose()
  let skyHandle = null;
  let waterHandle = null;
  let terrainMaterial = null;
  let riceMaterial = null;
  let externalWindUniform = null;
  let ownsWindUniform = false;
  const stylizedMatCache = new Map();

  function computeTargetState(styleId, moodKey, biome) {
    const sId = resolveStyleId(styleId);
    const mKey = resolveMoodKey(moodKey);
    const stylePack = STYLE_MOOD_PALETTES[sId];
    const p = stylePack[mKey];

    target.exposure = p.exposure;
    target.skyTop.setHex(p.skyTop);
    target.skyMid.setHex(p.skyMid);
    target.skyBot.setHex(p.skyBot);
    target.cloudColor.setHex(p.cloudColor);
    target.cloudShadow.setHex(p.cloudShadow);
    target.cloudCoverage = p.cloudCoverage;
    target.fog.setHex(p.fog);
    target.fogDensity = p.fogDensity;

    const sd = MOOD_SUN_DIRS[mKey];
    target.sunDir.set(sd[0], sd[1], sd[2]).normalize();
    target.sunColor.setHex(p.sunColor);
    target.sunIntensity = p.sunIntensity;
    target.hemiSky.setHex(p.hemiSky);
    target.hemiGround.setHex(p.hemiGround);
    target.hemiIntensity = p.hemiIntensity;
    target.fillColor.setHex(p.fillColor);
    target.fillIntensity = p.fillIntensity;

    target.waterSky.setHex(p.waterSky);
    target.waterShallow.setHex(p.waterShallow);
    target.waterDeep.setHex(p.waterDeep);
    target.waterFoam.setHex(p.waterFoam);
    target.waterAccent.setHex(p.waterAccent);

    target.rimColor.setHex(p.rimColor);
    target.rimStrength = p.rimStrength;
    target.inkColor.setHex(p.inkColor);
    target.inkStrength = p.inkStrength;
    target.shadowTint.setHex(p.shadowTint);
    target.grainStrength = p.grainStrength;
    target.washiTint.setHex(p.washiTint);
    target.goldColor.setHex(p.goldColor);
    target.vermilionColor.setHex(p.vermilionColor);
    target.nightFactor = p.nightFactor;
    target.rainFactor = p.rainFactor;

    target.valleyInner.setHex(p.valleyInner);
    target.valleyOuter.setHex(p.valleyOuter);
    target.karstNear.setHex(p.karstNear);
    target.karstMid.setHex(p.karstMid);
    target.karstFar.setHex(p.karstFar);
    target.mistCol.setHex(p.mistCol);
    target.mistOp = p.mistOp;
    target.winEmissive = p.winEmissive;
    target.decalOp = p.decalOp;
    target.firefly = p.firefly;
    target.hearthGlow = p.hearthGlow;

    // Subtly infuse seasonal repo biome in morning mood without diluting the art direction's identity
    if (mKey === "morning" && biome && stylePack.biomeBlend > 0) {
      const k = stylePack.biomeBlend;
      if (biome.skyTop !== undefined) target.skyTop.lerp(_biomeTmpColor.setHex(biome.skyTop), k);
      if (biome.skyMid !== undefined) target.skyMid.lerp(_biomeTmpColor.setHex(biome.skyMid), k);
      if (biome.skyBot !== undefined) target.skyBot.lerp(_biomeTmpColor.setHex(biome.skyBot), k);
      if (biome.fog !== undefined) target.fog.lerp(_biomeTmpColor.setHex(biome.fog), k);
      if (biome.waterSky !== undefined) target.waterSky.lerp(_biomeTmpColor.setHex(biome.waterSky), k);
      if (biome.waterShallow !== undefined) target.waterShallow.lerp(_biomeTmpColor.setHex(biome.waterShallow), k * 0.75);
      if (biome.waterDeep !== undefined) target.waterDeep.lerp(_biomeTmpColor.setHex(biome.waterDeep), k * 0.75);
      if (biome.karstNear !== undefined) target.karstNear.lerp(_biomeTmpColor.setHex(biome.karstNear), k);
      if (biome.karstMid !== undefined) target.karstMid.lerp(_biomeTmpColor.setHex(biome.karstMid), k);
      if (biome.karstFar !== undefined) target.karstFar.lerp(_biomeTmpColor.setHex(biome.karstFar), k);
    }

    return target;
  }

  function updateGradientRamp(styleId) {
    const ramp = GRADIENT_RAMPS[styleId] || GRADIENT_RAMPS.sunlit_painterly;
    gradientBuffer.set(ramp.data);
    sharedGradientTex.minFilter = ramp.filter;
    sharedGradientTex.magFilter = ramp.filter;
    sharedGradientTex.needsUpdate = true;
  }

  function stepUniforms(alpha) {
    const k = Math.max(0, Math.min(1, alpha));
    const snap = k >= 0.999;

    // Shared surface shader uniforms
    if (snap) {
      sharedUniforms.uPaddySunDir.value.copy(target.sunDir);
      sharedUniforms.uRimColor.value.copy(target.rimColor);
      sharedUniforms.uRimStrength.value = target.rimStrength;
      sharedUniforms.uInkColor.value.copy(target.inkColor);
      sharedUniforms.uInkStrength.value = target.inkStrength;
      sharedUniforms.uShadowTint.value.copy(target.shadowTint);
      sharedUniforms.uGrainStrength.value = target.grainStrength;
    } else {
      sharedUniforms.uPaddySunDir.value.lerp(target.sunDir, k).normalize();
      sharedUniforms.uRimColor.value.lerp(target.rimColor, k);
      sharedUniforms.uRimStrength.value += (target.rimStrength - sharedUniforms.uRimStrength.value) * k;
      sharedUniforms.uInkColor.value.lerp(target.inkColor, k);
      sharedUniforms.uInkStrength.value += (target.inkStrength - sharedUniforms.uInkStrength.value) * k;
      sharedUniforms.uShadowTint.value.lerp(target.shadowTint, k);
      sharedUniforms.uGrainStrength.value += (target.grainStrength - sharedUniforms.uGrainStrength.value) * k;
    }

    // Renderer exposure
    if (renderer) {
      renderer.toneMappingExposure = snap
        ? target.exposure
        : renderer.toneMappingExposure + (target.exposure - renderer.toneMappingExposure) * k;
    }

    // Scene exponential fog
    if (scene) {
      if (!scene.fog) {
        scene.fog = new THREE.FogExp2(target.fog.getHex(), target.fogDensity);
      } else {
        if (snap) {
          scene.fog.color.copy(target.fog);
          if ("density" in scene.fog) scene.fog.density = target.fogDensity;
        } else {
          scene.fog.color.lerp(target.fog, k);
          if ("density" in scene.fog) {
            scene.fog.density += (target.fogDensity - scene.fog.density) * k;
          }
        }
      }
    }

    // Lighting rig
    if (sunLight) {
      if (snap) {
        sunLight.color.copy(target.sunColor);
        sunLight.intensity = target.sunIntensity;
        _sunPosTmp.copy(target.sunDir).multiplyScalar(44.0);
        sunLight.position.copy(_sunPosTmp);
      } else {
        sunLight.color.lerp(target.sunColor, k);
        sunLight.intensity += (target.sunIntensity - sunLight.intensity) * k;
      }
    }
    if (hemiLight) {
      if (snap) {
        hemiLight.color.copy(target.hemiSky);
        hemiLight.groundColor.copy(target.hemiGround);
        hemiLight.intensity = target.hemiIntensity;
      } else {
        hemiLight.color.lerp(target.hemiSky, k);
        hemiLight.groundColor.lerp(target.hemiGround, k);
        hemiLight.intensity += (target.hemiIntensity - hemiLight.intensity) * k;
      }
    }
    if (fillLight) {
      if (snap) {
        fillLight.color.copy(target.fillColor);
        fillLight.intensity = target.fillIntensity;
      } else {
        fillLight.color.lerp(target.fillColor, k);
        fillLight.intensity += (target.fillIntensity - fillLight.intensity) * k;
      }
    }

    // Sky dome uniforms
    if (skyHandle) {
      const su = skyHandle.uniforms;
      su.uStyleMode.value = sharedUniforms.uStyleMode.value;
      su.uSunDir.value.copy(sharedUniforms.uPaddySunDir.value);
      if (snap) {
        su.uTopColor.value.copy(target.skyTop);
        su.uMidColor.value.copy(target.skyMid);
        su.uBotColor.value.copy(target.skyBot);
        su.uSunColor.value.copy(target.sunColor);
        su.uCloudColor.value.copy(target.cloudColor);
        su.uCloudShadowColor.value.copy(target.cloudShadow);
        su.uCloudCoverage.value = target.cloudCoverage;
        su.uNightFactor.value = target.nightFactor;
        su.uRainFactor.value = target.rainFactor;
        su.uWashiTint.value.copy(target.washiTint);
        su.uGoldColor.value.copy(target.goldColor);
        su.uVermilionColor.value.copy(target.vermilionColor);
      } else {
        su.uTopColor.value.lerp(target.skyTop, k);
        su.uMidColor.value.lerp(target.skyMid, k);
        su.uBotColor.value.lerp(target.skyBot, k);
        su.uSunColor.value.lerp(target.sunColor, k);
        su.uCloudColor.value.lerp(target.cloudColor, k);
        su.uCloudShadowColor.value.lerp(target.cloudShadow, k);
        su.uCloudCoverage.value += (target.cloudCoverage - su.uCloudCoverage.value) * k;
        su.uNightFactor.value += (target.nightFactor - su.uNightFactor.value) * k;
        su.uRainFactor.value += (target.rainFactor - su.uRainFactor.value) * k;
        su.uWashiTint.value.lerp(target.washiTint, k);
        su.uGoldColor.value.lerp(target.goldColor, k);
        su.uVermilionColor.value.lerp(target.vermilionColor, k);
      }
    }

    // Water shader uniforms
    if (waterHandle) {
      const wu = waterHandle.uniforms;
      wu.uStyleMode.value = sharedUniforms.uStyleMode.value;
      wu.uSunDir.value.copy(sharedUniforms.uPaddySunDir.value);
      if (snap) {
        wu.uSunColor.value.copy(target.sunColor);
        wu.uSkyColor.value.copy(target.waterSky);
        wu.uShallowColor.value.copy(target.waterShallow);
        wu.uDeepColor.value.copy(target.waterDeep);
        wu.uFoamColor.value.copy(target.waterFoam);
        wu.uAccentColor.value.copy(target.waterAccent);
        wu.uFogColor.value.copy(scene && scene.fog ? scene.fog.color : target.fog);
        wu.uFogDensity.value = scene && scene.fog && "density" in scene.fog ? scene.fog.density : target.fogDensity;
      } else {
        wu.uSunColor.value.lerp(target.sunColor, k);
        wu.uSkyColor.value.lerp(target.waterSky, k);
        wu.uShallowColor.value.lerp(target.waterShallow, k);
        wu.uDeepColor.value.lerp(target.waterDeep, k);
        wu.uFoamColor.value.lerp(target.waterFoam, k);
        wu.uAccentColor.value.lerp(target.waterAccent, k);
        if (scene && scene.fog) {
          wu.uFogColor.value.copy(scene.fog.color);
          if ("density" in scene.fog) wu.uFogDensity.value = scene.fog.density;
        } else {
          wu.uFogColor.value.lerp(target.fog, k);
          wu.uFogDensity.value += (target.fogDensity - wu.uFogDensity.value) * k;
        }
      }
    }
  }

  // Initialize target from default morning palette
  computeTargetState(activeStyleId, lastMoodKey, null);

  function createSkyDome() {
    if (skyHandle) return skyHandle;
    const uniforms = {
      uStyleMode: { value: sharedUniforms.uStyleMode.value },
      uTime: { value: 0.0 },
      uTopColor: { value: target.skyTop.clone() },
      uMidColor: { value: target.skyMid.clone() },
      uBotColor: { value: target.skyBot.clone() },
      uSunDir: { value: sharedUniforms.uPaddySunDir.value.clone() },
      uSunColor: { value: target.sunColor.clone() },
      uCloudColor: { value: target.cloudColor.clone() },
      uCloudShadowColor: { value: target.cloudShadow.clone() },
      uCloudCoverage: { value: target.cloudCoverage },
      uNightFactor: { value: target.nightFactor },
      uRainFactor: { value: target.rainFactor },
      uWashiTint: { value: target.washiTint.clone() },
      uGoldColor: { value: target.goldColor.clone() },
      uVermilionColor: { value: target.vermilionColor.clone() },
    };

    const geometry = new THREE.SphereGeometry(240, 32, 20);
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: true,
      uniforms,
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = "paddy_art_sky_dome";
    mesh.frustumCulled = false;

    skyHandle = {
      mesh,
      uniforms,
      update(elapsed) {
        uniforms.uTime.value = elapsed;
      },
    };
    return skyHandle;
  }

  function createWaterMaterial(sluicePositions = []) {
    const paddedSluices = [];
    for (let i = 0; i < 5; i++) {
      const src = sluicePositions && sluicePositions[i];
      if (src && typeof src.x === "number") {
        paddedSluices.push(new THREE.Vector3(src.x, src.y, src.z));
      } else {
        paddedSluices.push(new THREE.Vector3(9999, -999, 9999));
      }
    }

    const uniforms = {
      uStyleMode: { value: sharedUniforms.uStyleMode.value },
      uTime: { value: 0.0 },
      uSunDir: { value: sharedUniforms.uPaddySunDir.value.clone() },
      uSunColor: { value: target.sunColor.clone() },
      uSkyColor: { value: target.waterSky.clone() },
      uShallowColor: { value: target.waterShallow.clone() },
      uDeepColor: { value: target.waterDeep.clone() },
      uFoamColor: { value: target.waterFoam.clone() },
      uAccentColor: { value: target.waterAccent.clone() },
      uFogColor: { value: (scene && scene.fog ? scene.fog.color : target.fog).clone() },
      uFogDensity: { value: scene && scene.fog && "density" in scene.fog ? scene.fog.density : target.fogDensity },
      uSluicePos: { value: paddedSluices },
    };

    const material = new THREE.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      toneMapped: true,
      vertexShader: WATER_VERTEX_SHADER,
      fragmentShader: WATER_FRAGMENT_SHADER,
    });

    waterHandle = { material, uniforms };
    return waterHandle;
  }

  function createTerrainMaterial() {
    if (terrainMaterial) return terrainMaterial;
    const mat = new THREE.MeshToonMaterial({
      color: 0xffffff,
      vertexColors: true,
      gradientMap: sharedGradientTex,
    });
    mat.customProgramCacheKey = () => "paddy_art_terrain_v1";
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, sharedUniforms);
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          "#include <common>\nvarying vec3 vPaddyWorldPos;\nvarying vec3 vPaddyWorldNormal;"
        )
        .replace("#include <worldpos_vertex>", WORLD_DATA_VERTEX_INJECT);

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
uniform float uStyleMode;
uniform float uArtTime;
uniform vec3 uPaddySunDir;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform vec3 uInkColor;
uniform float uInkStrength;
uniform vec3 uShadowTint;
uniform float uGrainStrength;
varying vec3 vPaddyWorldPos;
varying vec3 vPaddyWorldNormal;
${GLSL_NOISE_HELPERS}`
        )
        .replace("#include <opaque_fragment>", TERRAIN_FRAGMENT_INJECT);
    };
    terrainMaterial = mat;
    return terrainMaterial;
  }

  function createStylizedMaterial(color, opts = {}) {
    const cHex = typeof color === "number" ? color.toString(16) : String(color);
    const rimScale = opts.rimScale ?? (opts.isFoliage ? 1.15 : 1.0);
    const inkScale = opts.inkScale ?? (opts.emissive !== undefined ? 0.35 : 1.0);
    const grainScale = opts.grainScale ?? 1.0;
    const key = [
      cHex,
      opts.emissive ?? 0,
      opts.emissiveIntensity ?? 0,
      opts.transparent ? 1 : 0,
      opts.opacity ?? 1,
      opts.vertexColors ? 1 : 0,
      opts.side ?? THREE.FrontSide,
      opts.flatShading ? 1 : 0,
      rimScale,
      inkScale,
      grainScale,
    ].join("|");

    let mat = stylizedMatCache.get(key);
    if (mat) return mat;

    mat = new THREE.MeshToonMaterial({
      color,
      gradientMap: sharedGradientTex,
      ...(opts.emissive !== undefined
        ? { emissive: opts.emissive, emissiveIntensity: opts.emissiveIntensity ?? 1 }
        : {}),
      ...(opts.transparent ? { transparent: true, opacity: opts.opacity ?? 1 } : {}),
      ...(opts.vertexColors ? { vertexColors: true } : {}),
      ...(opts.side !== undefined ? { side: opts.side } : {}),
      ...(opts.flatShading ? { flatShading: true } : {}),
    });

    const matRimUniform = { value: rimScale };
    const matInkUniform = { value: inkScale };
    const matGrainUniform = { value: grainScale };

    mat.customProgramCacheKey = () => "paddy_art_stylized_v1";
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, sharedUniforms);
      shader.uniforms.uMatRimScale = matRimUniform;
      shader.uniforms.uMatInkScale = matInkUniform;
      shader.uniforms.uMatGrainScale = matGrainUniform;

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          "#include <common>\nvarying vec3 vPaddyWorldPos;\nvarying vec3 vPaddyWorldNormal;"
        )
        .replace("#include <worldpos_vertex>", WORLD_DATA_VERTEX_INJECT);

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
uniform float uStyleMode;
uniform float uArtTime;
uniform vec3 uPaddySunDir;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform vec3 uInkColor;
uniform float uInkStrength;
uniform vec3 uShadowTint;
uniform float uGrainStrength;
uniform float uMatRimScale;
uniform float uMatInkScale;
uniform float uMatGrainScale;
varying vec3 vPaddyWorldPos;
varying vec3 vPaddyWorldNormal;
${GLSL_NOISE_HELPERS}`
        )
        .replace("#include <opaque_fragment>", STYLIZED_FRAGMENT_INJECT);
    };

    stylizedMatCache.set(key, mat);
    return mat;
  }

  function createRiceMaterial(windUniform) {
    if (riceMaterial) {
      if (windUniform) {
        externalWindUniform = windUniform;
        ownsWindUniform = false;
      }
      return riceMaterial;
    }
    ownsWindUniform = !windUniform;
    externalWindUniform = windUniform || { value: 0.0 };

    const mat = new THREE.MeshToonMaterial({
      color: 0xffffff,
      vertexColors: true,
      gradientMap: sharedGradientTex,
      side: THREE.DoubleSide,
    });
    mat.customProgramCacheKey = () => "paddy_art_rice_v1";
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, sharedUniforms);
      shader.uniforms.uWindTime = externalWindUniform;

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          "#include <common>\nuniform float uWindTime;\nvarying vec3 vPaddyWorldPos;\nvarying vec3 vPaddyWorldNormal;\nvarying float vPaddyBladeY;"
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
vPaddyBladeY = clamp(position.y, 0.0, 1.0);
#ifdef USE_INSTANCING
  vec2 wOrigin = instanceMatrix[3].xz;
#else
  vec2 wOrigin = modelMatrix[3].xz;
#endif
float swayW = transformed.y * transformed.y;
float gust = sin(uWindTime * 1.55 + wOrigin.x * 0.30 + wOrigin.y * 0.25)
           + 0.36 * cos(uWindTime * 2.50 + wOrigin.x * 0.65 - wOrigin.y * 0.50);
transformed.x += gust * 0.13 * swayW;
transformed.z += gust * 0.075 * swayW;`
        )
        .replace("#include <worldpos_vertex>", WORLD_DATA_VERTEX_INJECT);

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
uniform float uStyleMode;
uniform vec3 uPaddySunDir;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform vec3 uInkColor;
uniform float uInkStrength;
varying vec3 vPaddyWorldPos;
varying vec3 vPaddyWorldNormal;
varying float vPaddyBladeY;`
        )
        .replace("#include <opaque_fragment>", RICE_FRAGMENT_INJECT);
    };

    riceMaterial = mat;
    return riceMaterial;
  }

  function applyStyle(styleId, { moodKey = lastMoodKey, biome = lastBiomeRef, immediate = false } = {}) {
    const resolvedStyle = resolveStyleId(styleId);
    const resolvedMood = resolveMoodKey(moodKey);
    const styleChanged = resolvedStyle !== activeStyleId;
    const moodChanged = resolvedMood !== lastMoodKey;

    activeStyleId = resolvedStyle;
    lastMoodKey = resolvedMood;
    lastBiomeRef = biome ?? null;

    sharedUniforms.uStyleMode.value = STYLE_INDEX_BY_ID[activeStyleId];
    if (skyHandle) skyHandle.uniforms.uStyleMode.value = sharedUniforms.uStyleMode.value;
    if (waterHandle) waterHandle.uniforms.uStyleMode.value = sharedUniforms.uStyleMode.value;

    updateGradientRamp(activeStyleId);
    computeTargetState(activeStyleId, lastMoodKey, lastBiomeRef);

    // Keep directional sun shadow frustum aligned on discrete mood/style change (zero per-frame shadow rebuild!)
    if (sunLight && (styleChanged || moodChanged || immediate)) {
      _sunPosTmp.copy(target.sunDir).multiplyScalar(44.0);
      sunLight.position.copy(_sunPosTmp);
      if (renderer && renderer.shadowMap) {
        renderer.shadowMap.needsUpdate = true;
      }
    }

    if (immediate) {
      stepUniforms(1.0);
    }

    return target;
  }

  function update(elapsed, dt, { moodKey = lastMoodKey, biome = lastBiomeRef } = {}) {
    const resolvedMood = resolveMoodKey(moodKey);
    const moodChanged = resolvedMood !== lastMoodKey;
    const biomeChanged = biome !== undefined && biome !== lastBiomeRef;

    if (moodChanged || biomeChanged) {
      lastMoodKey = resolvedMood;
      if (biome !== undefined) lastBiomeRef = biome;
      computeTargetState(activeStyleId, lastMoodKey, lastBiomeRef);
      if (moodChanged && sunLight) {
        _sunPosTmp.copy(target.sunDir).multiplyScalar(44.0);
        sunLight.position.copy(_sunPosTmp);
        if (renderer && renderer.shadowMap) renderer.shadowMap.needsUpdate = true;
      }
    }

    sharedUniforms.uArtTime.value = elapsed;
    if (ownsWindUniform && externalWindUniform) externalWindUniform.value = elapsed;
    if (skyHandle) skyHandle.uniforms.uTime.value = elapsed;
    if (waterHandle) waterHandle.uniforms.uTime.value = elapsed;

    const safeDt = Math.min(0.1, Math.max(0.001, dt || 0.016));
    const lerpRate = Math.min(1.0, safeDt * 3.2);
    stepUniforms(lerpRate);
    return target;
  }

  function dispose() {
    sharedGradientTex.dispose();
    if (skyHandle) {
      skyHandle.mesh.geometry.dispose();
      skyHandle.mesh.material.dispose();
      skyHandle = null;
    }
    if (waterHandle) {
      waterHandle.material.dispose();
      waterHandle = null;
    }
    if (terrainMaterial) {
      terrainMaterial.dispose();
      terrainMaterial = null;
    }
    if (riceMaterial) {
      riceMaterial.dispose();
      riceMaterial = null;
    }
    for (const mat of stylizedMatCache.values()) {
      mat.dispose();
    }
    stylizedMatCache.clear();
  }

  return {
    getArtDirections: () => ART_DIRECTIONS,
    getActiveStyle: () => activeStyleId,
    createSkyDome,
    createWaterMaterial,
    createTerrainMaterial,
    createStylizedMaterial,
    createRiceMaterial,
    applyStyle,
    update,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 9. ADAPTIVE 60FPS PERFORMANCE GOVERNOR (Zero-allocation ring buffer)
// ---------------------------------------------------------------------------
const PERF_WINDOW = 60;
const DPR_STEP = 0.25;
const LOW_FPS_THRESHOLD = 50;
const LOW_FPS_HOLD_SEC = 2.0;
const HIGH_FPS_THRESHOLD = 58;
const HIGH_FPS_HOLD_SEC = 6.0;

export function createAdaptivePerfController({
  renderer = null,
  maxDpr = 1.5,
  minDpr = 1.0,
} = {}) {
  const safeMinDpr = Math.max(0.5, Number(minDpr) || 1.0);
  let requestedMaxDpr = Math.max(safeMinDpr, Number(maxDpr) || 1.5);

  const getDeviceDpr = () => {
    if (typeof window !== "undefined" && typeof window.devicePixelRatio === "number" && window.devicePixelRatio > 0) {
      return window.devicePixelRatio;
    }
    return requestedMaxDpr;
  };

  const getEffectiveMaxDpr = () => Math.max(safeMinDpr, Math.min(requestedMaxDpr, getDeviceDpr()));

  let currentDpr = getEffectiveMaxDpr();
  if (renderer && typeof renderer.setPixelRatio === "function") {
    renderer.setPixelRatio(currentDpr);
  }

  // Fixed typed-array ring buffer + pre-allocated scratch array for zero-GC percentile sorting
  const frameTimes = new Float32Array(PERF_WINDOW);
  const sortScratch = new Float32Array(PERF_WINDOW);
  let writeIdx = 0;
  let sampleCount = 0;
  let rollingSumMs = 0;

  let lowFpsSec = 0;
  let highFpsSec = 0;

  let cachedFps = 60;
  let cachedP50 = 16.67;
  let cachedP95 = 16.67;
  let statsDirty = false;

  // In-place insertion sort on sortScratch[0..n-1] (n <= 60, zero allocations, ~1us)
  function recomputePercentiles() {
    const n = sampleCount;
    if (n === 0) {
      cachedFps = 60;
      cachedP50 = 16.67;
      cachedP95 = 16.67;
      statsDirty = false;
      return;
    }

    for (let i = 0; i < n; i++) {
      sortScratch[i] = frameTimes[i];
    }
    for (let i = 1; i < n; i++) {
      const key = sortScratch[i];
      let j = i - 1;
      while (j >= 0 && sortScratch[j] > key) {
        sortScratch[j + 1] = sortScratch[j];
        j--;
      }
      sortScratch[j + 1] = key;
    }

    const avgMs = rollingSumMs / n;
    cachedFps = avgMs > 0.001 ? Math.round((1000 / avgMs) * 10) / 10 : 60;
    const p50Idx = Math.min(n - 1, Math.floor((n - 1) * 0.50));
    const p95Idx = Math.min(n - 1, Math.floor((n - 1) * 0.95));
    cachedP50 = Math.round(sortScratch[p50Idx] * 100) / 100;
    cachedP95 = Math.round(sortScratch[p95Idx] * 100) / 100;
    statsDirty = false;
  }

  function applyDpr(nextDpr) {
    const clamped = Math.max(safeMinDpr, Math.min(getEffectiveMaxDpr(), Math.round(nextDpr * 100) / 100));
    if (Math.abs(clamped - currentDpr) < 0.001) return;
    currentDpr = clamped;
    if (renderer && typeof renderer.setPixelRatio === "function") {
      renderer.setPixelRatio(currentDpr);
    }
  }

  function tick(dtMs) {
    // Ignore invalid ticks or background-tab pauses (>250ms) so they never falsely penalize DPR
    if (!(dtMs > 0) || dtMs > 250) return;

    if (sampleCount === PERF_WINDOW) {
      rollingSumMs -= frameTimes[writeIdx];
    } else {
      sampleCount++;
    }
    frameTimes[writeIdx] = dtMs;
    rollingSumMs += dtMs;
    writeIdx = (writeIdx + 1) % PERF_WINDOW;
    // Periodically resync sum once per window to eliminate long-run floating-point drift
    if (writeIdx === 0 && sampleCount === PERF_WINDOW) {
      let exact = 0;
      for (let i = 0; i < PERF_WINDOW; i++) exact += frameTimes[i];
      rollingSumMs = exact;
    }
    statsDirty = true;

    // Wait for at least 20 frames before making DPR scaling decisions
    if (sampleCount < 20) return;

    const avgMs = rollingSumMs / sampleCount;
    const rollingFps = avgMs > 0.001 ? 1000 / avgMs : 60;
    const dtSec = dtMs * 0.001;
    const effMax = getEffectiveMaxDpr();

    if (rollingFps < LOW_FPS_THRESHOLD) {
      lowFpsSec += dtSec;
      highFpsSec = 0;
      if (lowFpsSec > LOW_FPS_HOLD_SEC && currentDpr > safeMinDpr) {
        applyDpr(currentDpr - DPR_STEP);
        lowFpsSec = 0;
      }
    } else if (rollingFps >= HIGH_FPS_THRESHOLD) {
      highFpsSec += dtSec;
      lowFpsSec = 0;
      if (highFpsSec > HIGH_FPS_HOLD_SEC && currentDpr < effMax) {
        applyDpr(currentDpr + DPR_STEP);
        highFpsSec = 0;
      }
    } else {
      // Hysteresis deadband [50, 58): gently decay both counters without thrashing
      lowFpsSec = Math.max(0, lowFpsSec - dtSec * 0.5);
      highFpsSec = Math.max(0, highFpsSec - dtSec * 0.5);
    }
  }

  function getStats() {
    if (statsDirty) recomputePercentiles();
    const renderInfo = renderer && renderer.info && renderer.info.render;
    return {
      fps: cachedFps,
      p50Ms: cachedP50,
      p95Ms: cachedP95,
      dpr: currentDpr,
      calls: renderInfo ? renderInfo.calls : 0,
      triangles: renderInfo ? renderInfo.triangles : 0,
    };
  }

  function setMaxDpr(v) {
    const parsed = Number(v);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    requestedMaxDpr = Math.max(safeMinDpr, parsed);
    const effMax = getEffectiveMaxDpr();
    if (currentDpr > effMax) {
      applyDpr(effMax);
    }
  }

  return {
    tick,
    getStats,
    setMaxDpr,
  };
}
